/**
 * Split compile: partial evaluation at the dependency boundary.
 *
 * Every property expression is cut where its dependencies change. A subtree
 * that reads only feature data (`feature:<src>`, named derivations, constants)
 * gives the same answer for a feature whenever and wherever it runs, so it can
 * be evaluated once per feature where the tiles are made, and stored in the
 * tile as a hidden property (`__p_<layer>_<property>`). What reads zoom, app
 * state or per-feature status stays in the client style, which reads the baked
 * field instead of the subtree:
 *
 * ```
 * radius = interpolate(zoom, 10→1.5, 16→6) × (0.5 + clamp(riders / capacity, 0, 1.5))
 *          └──────── client ─────────┘     └────────────── server: __p_stop-dots_circle-radius ┘
 * ```
 *
 * Output: a client `Style` (compile it with `Compile` as usual, with any
 * Theme) and a `Plan`, plain JSON, that tells the tile maker what to compute
 * per source.
 *
 * **Theme stays on the client.** A baked subtree that produces a theme token
 * bakes the token's *name* (`"@warning"`), and the client maps names to colours
 * with a `match` that the compiler folds against the current palette. So a
 * theme switch recompiles the client style and never invalidates a tile.
 * Colour maths on tokens (`darken(theme("accent"), 0.35)`) is treated the same
 * way: the whole static colour expression becomes one name
 * (`"@darken(accent,0.35)"`), the client keeps the expression, and the compiler
 * folds it per theme. A token in any other position (compared, interpolated,
 * fed to arithmetic) keeps that subtree on the client: its value would depend
 * on the theme.
 *
 * Zoom is always client-side, even where it looks integral: a tile made at z12
 * is drawn from z12 to z13 (and overzoomed past the source's maxzoom), so a
 * baked zoom would be wrong for most frames.
 */
import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec"
import * as Data from "effect/Data"
import * as Derivation from "./Derivation.ts"
import * as Evaluate from "./Evaluate.ts"
import { deps, mapChildren, type Node, walk } from "./internal/node.ts"
import type { AnyLayer, Layer } from "./Layer.ts"
import { derivedProperty } from "./Source.ts"
import type { Style } from "./Style.ts"

export class SplitError extends Data.TaggedError("SplitError")<{
  readonly layer: string
  readonly property: string
  readonly message: string
}> {}

/** Where styling expressions are evaluated. `"client"`: all of them in the browser. */
export type Placement = "client" | "server"

/** A `Node` with no closures, theme tokens or runtime reads: what a plan carries across a process boundary. */
export type PlanNode =
  | { readonly _tag: "Lit"; readonly value: unknown }
  | { readonly _tag: "Get"; readonly source: string; readonly field: string }
  | { readonly _tag: "Derived"; readonly source: string; readonly field: string; readonly name: string }
  | { readonly _tag: "Call"; readonly op: string; readonly args: ReadonlyArray<PlanNode> }
  | {
    readonly _tag: "Curve"
    readonly kind: "interpolate" | "step"
    readonly input: PlanNode
    readonly base?: PlanNode | undefined
    readonly stops: ReadonlyArray<readonly [number, PlanNode]>
  }
  | {
    readonly _tag: "Match"
    readonly input: PlanNode
    readonly cases: ReadonlyArray<readonly [string | number, PlanNode]>
    readonly fallback: PlanNode
  }
  | { readonly _tag: "Case"; readonly branches: ReadonlyArray<readonly [PlanNode, PlanNode]>; readonly fallback: PlanNode }

export interface Bake {
  /** The hidden property the tile carries. */
  readonly property: string
  readonly node: PlanNode
  /** `layer.property` pairs that read it (identical subtrees share one property). */
  readonly usedBy: ReadonlyArray<string>
  /** Theme names it can produce; the client maps each to a colour. */
  readonly tokens: ReadonlyArray<string>
}

export interface PlanSource {
  readonly idField: string | undefined
  /** Raw fields the client style still reads. Anything else can be left out of the tiles. */
  readonly keep: ReadonlyArray<string>
  /** Named derivations the client style reads directly, and the property each is stored under. */
  readonly derive: ReadonlyArray<{ readonly property: string; readonly name: string }>
  readonly bake: ReadonlyArray<Bake>
}

/** Serializable: `JSON.parse(JSON.stringify(plan))` is the same plan. */
export interface Plan {
  readonly version: 1
  readonly placement: Placement
  readonly sources: Readonly<Record<string, PlanSource>>
}

export interface Split<L extends string = string> {
  /** Compile this with `Compile`; it reads the baked fields instead of the baked subtrees. */
  readonly client: Style<L>
  readonly plan: Plan
}

export interface Options {
  readonly placement: Placement
  /** Prefix of baked properties. Default `"__p_"`. */
  readonly prefix?: string
}

// ── the cut ──────────────────────────────────────────────────────────────────

class NotBakeable extends Error {}

/**
 * Reads feature data, and nothing that changes after the tile is made. The
 * gpu target cuts at the same boundary: these subtrees become vertex
 * attributes, evaluated once per feature on the CPU.
 */
export const featureOnly = (n: Node) => {
  const d = deps(n)
  return d.size > 0 && [...d].every((x) => x.startsWith("feature:"))
}

/** Contains a theme token or colour maths: its value depends on the `Theme`. */
export const themed = (n: Node) => {
  let found = false
  walk(n, (m) => {
    if (m._tag === "Token" || m._tag === "ColorOp") found = true
  })
  return found
}

/** A stable, readable name for a static theme expression: `accent`, `darken(accent,0.35)`. */
export const describe = (n: Node): string => {
  switch (n._tag) {
    case "Token":
      return n.token
    case "ColorOp":
      return `${n.op}(${describe(n.color)},${n.amount})`
    case "Lit":
      return String(n.value)
    default:
      return JSON.stringify(n)
  }
}

/**
 * Turn a feature-only subtree into a plan node. `output` is true where the
 * value can be the subtree's result (a branch of case/match/step): only there
 * can a theme expression be replaced by its name.
 */
const toPlan = (n: Node, output: boolean, tokens: Map<string, Node>, where: string): PlanNode => {
  if (deps(n).size === 0 && themed(n)) {
    if (!output) throw new NotBakeable()
    const key = `@${describe(n)}`
    tokens.set(key, n)
    return { _tag: "Lit", value: key }
  }
  const go = (m: Node, out: boolean) => toPlan(m, out, tokens, where)
  switch (n._tag) {
    case "Lit":
      return { _tag: "Lit", value: n.value }
    case "Get":
      return { _tag: "Get", source: n.source, field: n.field }
    case "Derived":
      if (!n.name) {
        throw new SplitError({
          layer: where.split(".")[0]!,
          property: where,
          message: `derivation "${n.field}" is a closure and can't run where tiles are made; define it with Derivation.named`
        })
      }
      return { _tag: "Derived", source: n.source, field: n.field, name: n.name }
    case "Call":
      return { _tag: "Call", op: n.op, args: n.args.map((a) => go(a, false)) }
    case "Curve":
      return {
        _tag: "Curve",
        kind: n.kind,
        input: go(n.input, false),
        base: n.base && go(n.base, output),
        // interpolating between two colour *names* has no meaning
        stops: n.stops.map(([z, o]) => [z, go(o, output && n.kind === "step")] as const)
      }
    case "Match":
      return {
        _tag: "Match",
        input: go(n.input, false),
        cases: n.cases.map(([k, o]) => [k, go(o, output)] as const),
        fallback: go(n.fallback, output)
      }
    case "Case":
      return {
        _tag: "Case",
        branches: n.branches.map(([c, o]) => [go(c, false), go(o, output)] as const),
        fallback: go(n.fallback, output)
      }
    default:
      // Zoom, State, Status: excluded by `featureOnly`; a static Token/ColorOp is handled above.
      throw new NotBakeable()
  }
}

interface SourceAcc {
  idField: string | undefined
  keep: Set<string>
  derive: Map<string, string>
  bake: Map<string, { property: string; node: PlanNode; usedBy: Array<string>; tokens: Array<string> }>
  names: Set<string>
}

export const split = <L extends string>(style: Style<L>, options: Options): Split<L> => {
  const prefix = options.prefix ?? "__p_"
  const sources = new Map<string, SourceAcc>()

  const bakeIn = (acc: SourceAcc, layer: string, key: string, n: Node): Node => {
    const where = `${layer}.${key}`
    const go = (m: Node): Node => {
      if (m._tag !== "Get" && m._tag !== "Lit" && featureOnly(m)) {
        const tokens = new Map<string, Node>()
        let plan: PlanNode | undefined
        try {
          plan = toPlan(m, true, tokens, where)
        } catch (e) {
          if (!(e instanceof NotBakeable)) throw e
        }
        if (plan) return replace(acc, where, plan, tokens, m)
      }
      return mapChildren(m, go)
    }
    return go(n)
  }

  const replace = (acc: SourceAcc, where: string, plan: PlanNode, tokens: Map<string, Node>, original: Node): Node => {
    const id = JSON.stringify(plan)
    let entry = acc.bake.get(id)
    if (!entry) {
      const base = `${prefix}${where.replace(".", "_")}`
      let property = base
      for (let i = 1; acc.names.has(property); i++) property = `${base}_${i}`
      acc.names.add(property)
      entry = { property, node: plan, usedBy: [], tokens: [...tokens.keys()] }
      acc.bake.set(id, entry)
    }
    if (!entry.usedBy.includes(where)) entry.usedBy.push(where)
    const source = original._tag === "Get" || original._tag === "Derived" ? original.source : sourceOf(original)
    const get: Node = { _tag: "Get", source, field: entry.property }
    if (tokens.size === 0) return get
    // name → colour, folded by the compiler against whatever Theme it's given
    return { _tag: "Match", input: get, cases: [...tokens], fallback: get }
  }

  const layers: Array<AnyLayer> = style.layers.map((layer) => {
    if (layer._tag === "RawLayer" || !layer.source) return layer
    const src = layer.source
    let acc = sources.get(src.id)
    if (!acc) {
      acc = { idField: src.idField, keep: new Set(), derive: new Map(), bake: new Map(), names: new Set() }
      sources.set(src.id, acc)
    }
    const rewrite = (key: string, n: Node) => (options.placement === "server" ? bakeIn(acc, layer.id, key, n) : n)
    const section = (s: Readonly<Record<string, Node>>) =>
      Object.fromEntries(Object.entries(s).map(([k, n]) => [k, rewrite(k, n)]))
    const next: Layer<string> = {
      ...layer,
      paint: section(layer.paint),
      layout: section(layer.layout),
      filter: layer.filter && rewrite("filter", layer.filter),
      visibleWhen: layer.visibleWhen && rewrite("visibleWhen", layer.visibleWhen)
    }
    // What the client still reads from the tile.
    for (const n of [...Object.values(next.paint), ...Object.values(next.layout), next.filter, next.visibleWhen]) {
      if (!n) continue
      walk(n, (m) => {
        if (m._tag === "Get" && !acc.names.has(m.field)) acc.keep.add(m.field)
        if (m._tag === "Derived") {
          if (!m.name) {
            throw new SplitError({
              layer: layer.id,
              property: m.field,
              message: `derivation "${m.field}" is a closure; tiles made elsewhere can't compute it. Use Derivation.named`
            })
          }
          acc.derive.set(derivedProperty(m.field), m.name)
        }
      })
    }
    return next
  })

  const plan: Plan = {
    version: 1,
    placement: options.placement,
    sources: Object.fromEntries(
      [...sources].map(([id, acc]) => [id, {
        idField: acc.idField,
        keep: [...new Set([...(acc.idField ? [acc.idField] : []), ...acc.keep])].sort(),
        derive: [...acc.derive].map(([property, name]) => ({ property, name })),
        bake: [...acc.bake.values()]
      }])
    )
  }
  return { client: Object.assign(Object.create(Object.getPrototypeOf(style)), { ...style, layers }), plan }
}

const sourceOf = (n: Node): string => {
  let src: string | undefined
  walk(n, (m) => {
    if (src === undefined && (m._tag === "Get" || m._tag === "Derived")) src = m.source
  })
  return src!
}

// ── the other side: running a plan ───────────────────────────────────────────

/**
 * Compile a plan's source entry into a per-feature function that returns the
 * fields to add to the feature (derived and baked). Named derivations are
 * resolved from the registry here, so this throws if the module that defines
 * one wasn't imported in this process.
 */
export const baker = (source: PlanSource): (properties: Readonly<Record<string, unknown>>) => Record<string, unknown> => {
  // A feature's derivations are computed once, however many bakes read them.
  const memo = new Map<string, unknown>()
  const resolved = new Map<string, (p: unknown) => unknown>()
  const run = (name: string, p: unknown) => {
    if (memo.has(name)) return memo.get(name)
    let f = resolved.get(name)
    if (!f) resolved.set(name, f = Derivation.resolve(name))
    const v = f(p)
    memo.set(name, v)
    return v
  }
  const hydrate = (n: PlanNode): Node => {
    if (n._tag === "Derived") {
      const name = n.name
      return { _tag: "Derived", source: n.source, field: n.field, name, fn: (p) => run(name, p) }
    }
    // every other plan node is already a valid Node (a JSON round trip only drops `base: undefined`)
    return mapChildren(n as unknown as Node, (c) => hydrate(c as unknown as PlanNode))
  }
  const derive = source.derive.map((d) => [d.property, d.name] as const)
  const bakes = source.bake.map((b) => [b.property, hydrate(b.node)] as const)
  return (properties) => {
    memo.clear()
    const out: Record<string, unknown> = {}
    for (const [property, name] of derive) out[property] = run(name, properties)
    for (const [property, node] of bakes) out[property] = Evaluate.node(node, { properties })
    return out
  }
}

// ── measuring the client side ────────────────────────────────────────────────

export interface ClientCost {
  /** Size of the client style JSON. */
  readonly bytes: number
  /** Expression operators in layer properties and filters. */
  readonly nodes: number
  /** Operators in expressions MapLibre evaluates per feature (they read `get` or `feature-state`). */
  readonly perFeatureNodes: number
}

const countOps = (v: unknown): number =>
  Array.isArray(v)
    ? (typeof v[0] === "string" && v[0] !== "literal" ? 1 : 0) + v.reduce((s: number, x) => s + countOps(x), 0)
    : 0

const readsFeature = (v: unknown): boolean =>
  Array.isArray(v) && (v[0] === "get" || v[0] === "feature-state" || v.some(readsFeature))

export const clientCost = (spec: StyleSpecification): ClientCost => {
  let nodes = 0
  let perFeatureNodes = 0
  for (const layer of spec.layers) {
    const l = layer as { paint?: object; layout?: object; filter?: unknown }
    for (const v of [...Object.values(l.paint ?? {}), ...Object.values(l.layout ?? {}), l.filter]) {
      const k = countOps(v)
      nodes += k
      if (readsFeature(v)) perFeatureNodes += k
    }
  }
  return { bytes: JSON.stringify(spec).length, nodes, perFeatureNodes }
}
