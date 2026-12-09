/**
 * Palette slots: one slot assignment, derived from the compiler's tier
 * analysis, for every consumer that stores an index instead of a value.
 *
 * **A slot is a residual.** Take a layer's palette-carried properties (its
 * colours, its stroke width, its opacity) and its `visibleWhen`. Evaluate every
 * maximal feature-only subtree (`Split`'s cut: reads `feature:<src>` and
 * nothing that changes after a tile is made) against one feature and fold.
 * What remains reads only theme tokens, `state`, `status` and `zoom`: the
 * runtime tiers. Two features whose residuals print the same are styled the
 * same under every theme, every app state and every status, so they share a
 * slot. A palette is the residuals evaluated once for the current theme and
 * state, per status tag:
 *
 *   residual(stop R3, metro, load 0.4) = { fill:    match(status; Idle: token(accent), Hovered: token(accent), …)
 *                                          stroke:  match(status; …, Selected: darken(token(accent), 0.35))
 *                                          visible: any(isNull(state(selectedRoute)), "R3" == state(selectedRoute)) }
 *
 * Tiers land like this:
 *
 *   static, feature   → which slot (the index a pixel, a pick entry or a vertex stores)
 *   theme, state      → the palette: one row per slot, rewritten on change
 *   status            → a palette column per tag; the consumer picks the column per feature
 *   zoom              → baked where the consumer is zoom-banded (tiles), else the palette depends on zoom
 *
 * **Explosion guard.** A feature-only subtree with many distinct values (a
 * continuous ramp, an id compared with state) would give one slot per value.
 * `make` counts each subtree's distinct values over the data first; one over
 * `budget` becomes a *hole*: it stays a per-feature attribute (`$h0`, …), and
 * the residual keeps it as a read. A property whose residual has a hole is
 * not palette-resolvable: the consumer must evaluate it per feature (a
 * shader does; a cooked tile cannot, so it bakes the property in pixels and
 * repaints on change).
 */
import { Evaluate, type Layer as L, type Theme } from "@stagemap/style"
import * as Spec from "../../packages/pick/src/Spec.ts"
import * as Color from "../../packages/style/src/internal/color.ts"
import { deps, mapChildren, type Node, walk } from "../../packages/style/src/internal/node.ts"

type Layer = L.Layer
type Palette = Theme.Palette
type Props = Readonly<Record<string, unknown>>

/** What a palette row holds, by role rather than by MapLibre property name, so layers of different types can share rows. */
export const ROLES = ["fill", "stroke", "strokeWidth", "opacity"] as const
export type Role = (typeof ROLES)[number]

const PROPERTY: Readonly<Record<string, Partial<Record<Role, string>>>> = {
  circle: { fill: "circle-color", stroke: "circle-stroke-color", strokeWidth: "circle-stroke-width", opacity: "circle-opacity" },
  line: { fill: "line-color", opacity: "line-opacity" },
  fill: { fill: "fill-color", stroke: "fill-outline-color", opacity: "fill-opacity" }
}
export const propertyOf = (layer: Layer, role: Role): string | undefined => PROPERTY[layer.type]?.[role]

export const print = Spec.print

/** Reads feature data and nothing that changes after a tile is made: `Split`'s cut. */
export const featureOnly = (n: Node): boolean => {
  const d = deps(n)
  if (!(d.size > 0 && [...d].every((x) => x.startsWith("feature:")))) return false
  // A theme token inside stays in the residual (Split bakes its *name* for the same reason): only its branch choice is the feature's.
  let themed = false
  walk(n, (m) => (m._tag === "Token" || m._tag === "ColorOp") && (themed = true))
  return !themed
}

const lit = (value: unknown): Node => ({ _tag: "Lit", value })
const isLit = (n: Node): n is { readonly _tag: "Lit"; readonly value: unknown } => n._tag === "Lit"

/** Constant folding after substitution: enough for match/case/any/all over literals. */
export const fold = (n0: Node): Node => {
  const n = mapChildren(n0, fold)
  switch (n._tag) {
    case "Match":
      if (isLit(n.input)) {
        const hit = n.cases.find(([k]) => k === (n.input as { value: unknown }).value)
        return hit ? hit[1] : n.fallback
      }
      return n
    case "Case": {
      const branches = n.branches.filter(([c]) => !(isLit(c) && !c.value))
      if (branches.length && isLit(branches[0]![0])) return branches[0]![1]
      if (!branches.length) return n.fallback
      return branches.length === n.branches.length ? n : { ...n, branches }
    }
    case "Curve":
      if (n.kind === "step" && isLit(n.input)) {
        let out = n.base!
        for (const [z, o] of n.stops) if (Number(n.input.value) >= z) out = o
        return out
      }
      return n
    case "Call": {
      if (n.op === "any" || n.op === "all") {
        const short = n.op === "any"
        if (n.args.some((a) => isLit(a) && Boolean(a.value) === short)) return lit(short)
        const rest = n.args.filter((a) => !isLit(a))
        if (rest.length === 0) return lit(!short)
        if (rest.length === 1) return rest[0]!
        return rest.length === n.args.length ? n : { ...n, args: rest }
      }
      if (n.args.every(isLit)) return lit(Evaluate.node(n, {}))
      return n
    }
    default:
      return n
  }
}

/** Every maximal feature-only subtree of `n`, keyed by its print. */
const featureSubtrees = (n: Node, out: Map<string, Node>) => {
  if (featureOnly(n)) {
    out.set(print(n), n)
    return
  }
  mapChildren(n, (c) => (featureSubtrees(c, out), c))
}

/**
 * Substitute a feature into `n`: each maximal feature-only subtree becomes its
 * value, or, if it is a hole, a read of the hole's attribute. Then fold.
 */
export const residual = (n: Node, properties: Props, holes: ReadonlyMap<string, string> = new Map()): Node => {
  const go = (m: Node): Node => {
    if (featureOnly(m)) {
      const hole = holes.get(print(m))
      if (hole !== undefined) return { _tag: "Get", source: "$", field: hole }
      return lit(Evaluate.node(m, { properties }) ?? null)
    }
    return mapChildren(m, go)
  }
  return fold(go(n))
}

export interface Hole {
  readonly name: string
  readonly layer: string
  readonly role: Role | "visible"
  /** The feature-only subtree that stays per feature. */
  readonly node: string
  readonly distinct: number
}

/** One slot: a residual per role, and the visibility residual. */
export interface Row {
  readonly key: string
  readonly roles: Readonly<Partial<Record<Role, Node>>>
  readonly visible: Node | undefined
  /** Index into `classes`: rows with the same visibility residual are shown and hidden together. */
  readonly visibilityClass: number
  /** The status the residual reads, if any (one per source in stagemap). */
  readonly status: { readonly name: string; readonly tags: ReadonlyArray<string>; readonly initial: string } | undefined
  readonly zoom: boolean
  /** Roles whose residual keeps a hole: not resolvable from the palette alone. */
  readonly holed: ReadonlyArray<Role | "visible">
}

export interface LayerInfo {
  readonly id: string
  readonly type: string
  readonly roles: ReadonlyArray<Role>
  readonly holes: ReadonlyArray<Hole>
  /** Distinct values of each feature-only subtree, before the budget is applied. */
  readonly subtrees: ReadonlyArray<{ readonly role: Role | "visible"; readonly node: string; readonly distinct: number }>
}

export interface Options {
  /** A feature-only subtree with more distinct values than this becomes a hole. Default 64. */
  readonly budget?: number
  /** Roles the palette carries. Default: all of them. Radius and width are geometry and never in the palette. */
  readonly roles?: ReadonlyArray<Role>
}

export interface Table {
  readonly layers: ReadonlyArray<Layer>
  readonly info: ReadonlyArray<LayerInfo>
  readonly rows: ReadonlyArray<Row>
  /** Distinct visibility residuals, printed; `"true"` for always visible. */
  readonly classes: ReadonlyArray<string>
  readonly classNodes: ReadonlyArray<Node | undefined>
  /** The slot a feature of layer `li` takes. Interns new rows, so it also works on data `make` did not see. */
  slotOf(li: number, properties: Props): number
  /** Values of the layer's holes for a feature, in `info[li].holes` order. */
  holesOf(li: number, properties: Props): Array<number>
}

const statusOf = (nodes: ReadonlyArray<Node | undefined>): Row["status"] => {
  let found: Row["status"]
  for (const n of nodes) {
    if (!n) continue
    walk(n, (m) => {
      if (m._tag === "Status") found = { name: m.status.name, tags: m.status.tags, initial: m.status.initial }
    })
  }
  return found
}

const readsZoom = (nodes: ReadonlyArray<Node | undefined>) => nodes.some((n) => n !== undefined && deps(n).has("zoom"))
const readsHole = (n: Node | undefined) => {
  let found = false
  if (n) walk(n, (m) => m._tag === "Get" && m.source === "$" && (found = true))
  return found
}

/**
 * Build the slot table for `layers` over `data` (source id → features). Every
 * consumer calls `slotOf` with the same table, so a slot means the same thing
 * in a cooked tile, a pick tile and a vertex buffer.
 */
export const make = (layers: ReadonlyArray<Layer>, data: Readonly<Record<string, ReadonlyArray<{ readonly properties: Props }>>>, options: Options = {}): Table => {
  const budget = options.budget ?? 64
  const roles = options.roles ?? ROLES
  const info: Array<LayerInfo> = []
  const holeMaps: Array<Map<string, string>> = []
  const holeNodes: Array<Array<Node>> = []

  layers.forEach((layer) => {
    const present = roles.filter((r) => {
      const p = propertyOf(layer, r)
      return p !== undefined && layer.paint[p] !== undefined
    })
    const parts: Array<[Role | "visible", Node]> = [
      ...present.map((r) => [r, layer.paint[propertyOf(layer, r)!]!] as [Role, Node]),
      ...(layer.visibleWhen ? [["visible", layer.visibleWhen] as ["visible", Node]] : [])
    ]
    const features = layer.source ? data[layer.source.id] ?? [] : []
    const subtrees: Array<LayerInfo["subtrees"][number]> = []
    const holes: Array<Hole> = []
    const map = new Map<string, string>()
    const nodes: Array<Node> = []
    for (const [role, n] of parts) {
      const found = new Map<string, Node>()
      featureSubtrees(n, found)
      for (const [key, sub] of found) {
        const values = new Set<string>()
        for (const f of features) {
          values.add(JSON.stringify(Evaluate.node(sub, { properties: f.properties }) ?? null))
          if (values.size > budget) break
        }
        // exact count only up to the budget; past it, keep counting for the report (bounded by the data)
        let distinct = values.size
        if (distinct > budget) {
          const all = new Set<string>()
          for (const f of features) all.add(JSON.stringify(Evaluate.node(sub, { properties: f.properties }) ?? null))
          distinct = all.size
        }
        subtrees.push({ role, node: key, distinct })
        if (distinct > budget && !map.has(key)) {
          const name = `$h${map.size}`
          map.set(key, name)
          nodes.push(sub)
          holes.push({ name, layer: layer.id, role, node: key, distinct })
        }
      }
    }
    info.push({ id: layer.id, type: layer.type, roles: present, holes, subtrees })
    holeMaps.push(map)
    holeNodes.push(nodes)
  })

  const rows: Array<Row> = []
  const index = new Map<string, number>()
  const classes: Array<string> = []
  const classNodes: Array<Node | undefined> = []
  const classIndex = new Map<string, number>()

  const slotOf = (li: number, properties: Props): number => {
    const layer = layers[li]!
    const holes = holeMaps[li]!
    const r: Partial<Record<Role, Node>> = {}
    for (const role of info[li]!.roles) r[role] = residual(layer.paint[propertyOf(layer, role)!]!, properties, holes)
    const visible = layer.visibleWhen && residual(layer.visibleWhen, properties, holes)
    const alwaysVisible = visible === undefined || (isLit(visible) && visible.value === true)
    const vkey = alwaysVisible ? "true" : print(visible!)
    const key = `${ROLES.map((role) => (r[role] ? `${role}=${print(r[role]!)}` : "")).join(";")}|${vkey}`
    let s = index.get(key)
    if (s === undefined) {
      let c = classIndex.get(vkey)
      if (c === undefined) {
        classIndex.set(vkey, c = classes.length)
        classes.push(vkey)
        classNodes.push(alwaysVisible ? undefined : visible)
      }
      const all = [...Object.values(r), visible]
      rows.push({
        key,
        roles: r,
        visible: alwaysVisible ? undefined : visible,
        visibilityClass: c,
        status: statusOf(all),
        zoom: readsZoom(all),
        holed: [...(Object.entries(r) as Array<[Role, Node]>).filter(([, n]) => readsHole(n)).map(([k]) => k), ...(readsHole(visible) ? ["visible" as const] : [])]
      })
      index.set(key, s = rows.length - 1)
    }
    return s
  }
  const holesOf = (li: number, properties: Props) => holeNodes[li]!.map((n) => Number(Evaluate.node(n, { properties })))
  return { layers, info, rows, classes, classNodes, slotOf, holesOf }
}

// ── palettes ────────────────────────────────────────────────────────────────

export interface Env {
  readonly palette: Palette
  readonly state?: Props
  readonly zoom?: number
}

/** RGBA 0–255 straight alpha, as one 32-bit word (little endian: R in the low byte). */
export const rgba = (c: string): number => {
  const [r, g, b, a] = Color.parse(c)
  return (Math.round(r) | (Math.round(g) << 8) | (Math.round(b) << 16) | (Math.round(a * 255) << 24)) >>> 0
}

/** Evaluate a residual for one status tag. `undefined` when the residual has a hole. */
const value = (row: Row, n: Node | undefined, env: Env, tag: string | undefined): unknown => {
  if (!n) return undefined
  const status = row.status && tag ? { [row.status.name]: tag } : undefined
  return Evaluate.node(n, { palette: env.palette, ...(env.state ? { state: env.state } : {}), zoom: env.zoom ?? 0, ...(status ? { status } : {}) })
}

/** Whether each visibility class is shown under `state`: what a route filter rewrites. */
export const visibility = (table: Table, state: Props = {}): Uint8Array => {
  const out = new Uint8Array(table.classes.length)
  table.classNodes.forEach((n, i) => (out[i] = n === undefined || Evaluate.node(n, { state, zoom: 0 }) ? 1 : 0))
  return out
}

/**
 * The palette a CLUT consumer uploads: one RGBA word per (slot, role) entry,
 * at each row's initial status; a hidden slot resolves to `hidden` (the
 * paper, or 0 for transparent). `entries` lists (slot, role) pairs in the
 * consumer's own index order.
 */
export const clut = (table: Table, entries: ReadonlyArray<readonly [number, Role]>, env: Env, hidden: number): Uint32Array => {
  const shown = visibility(table, env.state)
  const out = new Uint32Array(entries.length)
  entries.forEach(([slot, role], i) => {
    const row = table.rows[slot]
    if (!row) return void (out[i] = hidden) // the paper's entry
    if (!shown[row.visibilityClass]) out[i] = hidden
    else out[i] = rgba(String(value(row, row.roles[role], env, row.status?.initial)))
  })
  return out
}

/** Colour of each (slot, role) entry ignoring visibility: what a stack-walking consumer reads after it has found a visible entry. */
export const colours = (table: Table, entries: ReadonlyArray<readonly [number, Role]>, env: Env): Uint32Array => {
  const out = new Uint32Array(entries.length)
  entries.forEach(([slot, role], i) => {
    const row = table.rows[slot]
    if (!row) return // the paper's entry: the caller sets it
    out[i] = rgba(String(value(row, row.roles[role], env, row.status?.initial)))
  })
  return out
}

/**
 * The GPU palette: a float texture, one texel row per slot, columns
 * `role × status tag` then one `visible` column. Colours straight RGBA in
 * 0–1; numbers in `.r`. `tags` is the status tag order the shader indexes by.
 */
export const texture = (table: Table, roles: ReadonlyArray<Role>, tags: ReadonlyArray<string>, env: Env): { readonly data: Float32Array; readonly width: number; readonly height: number } => {
  const width = roles.length * tags.length + 1
  const height = table.rows.length
  const data = new Float32Array(width * height * 4)
  const shown = visibility(table, env.state)
  table.rows.forEach((row, s) => {
    roles.forEach((role, ri) => {
      tags.forEach((tag, ti) => {
        const at = (s * width + ri * tags.length + ti) * 4
        const v = value(row, row.roles[role], env, tag)
        if (v === undefined) return
        if (typeof v === "number") data[at] = v
        else {
          const [r, g, b, a] = Color.parse(String(v))
          data.set([r / 255, g / 255, b / 255, a], at)
        }
      })
    })
    data[(s * width + width - 1) * 4] = shown[row.visibilityClass]!
  })
  return { data, width, height }
}

// ── the explosion report ────────────────────────────────────────────────────

export interface Count {
  /** Rows (slots) in the table. */
  readonly slots: number
  readonly classes: number
  /** Distinct colour residuals per role, ignoring visibility: the factor visibility multiplies. */
  readonly colourResiduals: number
  /** Slots if colour and visibility were indexed separately (two small indices instead of one product). */
  readonly factored: number
  readonly holes: ReadonlyArray<Hole>
}

export const count = (table: Table): Count => {
  const colour = new Set(table.rows.map((r) => r.key.split("|")[0]))
  return {
    slots: table.rows.length,
    classes: table.classes.length,
    colourResiduals: colour.size,
    factored: colour.size + table.classes.length,
    holes: table.info.flatMap((i) => i.holes)
  }
}
