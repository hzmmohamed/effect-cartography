/**
 * What picking needs to know about a style, and when each part can be known.
 *
 * Picking is a third interpreter over the style tree. For each pickable layer
 * it keeps three expressions, cut at the same dependency boundary `Split` uses:
 *
 * - `reach`: how far from the geometry a pointer still hits, in screen pixels
 *   (circle radius + stroke width; half the line width, or half of
 *   `gap + 2 × width`, as MapLibre's own query does). It reads the zoom and
 *   feature fields, so a pick tile evaluates it once per feature at the tile's
 *   zoom. Status and state in a size expression take their initial values.
 * - `keep`: the hard filter, plus `visibleWhen` when that reads no state or
 *   status. Fixed once the tile is made, so features failing it are never drawn
 *   into a pick tile.
 * - `visible`: a `visibleWhen` that reads state or status. Its feature-only
 *   subtrees become columns (evaluated where the tile is made and stored per
 *   feature); what is left reads only columns, state, status and zoom, and is
 *   evaluated at lookup time with the live state. A route filter therefore
 *   never changes a pick tile; it changes which candidate wins.
 *
 * The spec is built from the style the map actually draws: for pre-styled
 * tiles that is `Split.split(…).client`, whose expressions read the baked
 * `__p_*` fields, so the radius the tile maker evaluates is the radius
 * MapLibre draws.
 */
import type { Expr, Layer, Style } from "@stagemap/style"

export type Node = Expr.Node

export type Kind = "circle" | "line"

export interface Column {
  /** Stored as this property; `visible` reads it with a `Get`. */
  readonly name: string
  readonly node: Node
}

export interface PickLayer {
  readonly id: string
  readonly kind: Kind
  /** The source whose features the layer draws: the tile layer that carries them. */
  readonly source: string
  readonly idField: string | undefined
  readonly reach: Node
  readonly keep: Node | undefined
  readonly visible: Node | undefined
  readonly columns: ReadonlyArray<Column>
  readonly minzoom: number | undefined
  readonly maxzoom: number | undefined
}

export interface Options {
  /** Layer ids to pick from. Default: every circle and line layer with a source. */
  readonly layers?: ReadonlyArray<string>
  /**
   * Visibility classes kept per pixel of a pick tile (the topmost feature of
   * each, topmost first; see `Raster`). Only pixels where more classes
   * overlap lose their bottom ones. Default 4.
   */
  readonly depth?: number
}

export interface Spec {
  /** Bottom to top, in style order: later layers draw over earlier ones. */
  readonly layers: ReadonlyArray<PickLayer>
  readonly depth: number
  /**
   * A fingerprint of everything a pick tile depends on besides the data: layer
   * ids, geometry kinds, the reach, keep and column expressions, and the
   * depth. State values are not part of it (they are only read at lookup), so
   * one pick tile serves every user.
   */
  readonly hash: string
}

// ── a small walk over the expression tree (the package exports only the type) ──

const children = (n: Node): ReadonlyArray<Node> => {
  switch (n._tag) {
    case "Call":
      return n.args
    case "ColorOp":
      return [n.color]
    case "Curve":
      return [n.input, ...(n.base ? [n.base] : []), ...n.stops.map(([, o]) => o)]
    case "Match":
      return [n.input, ...n.cases.map(([, o]) => o), n.fallback]
    case "Case":
      return [...n.branches.flatMap(([c, o]) => [c, o]), n.fallback]
    default:
      return []
  }
}

const mapChildren = (n: Node, f: (c: Node) => Node): Node => {
  switch (n._tag) {
    case "Call":
      return { ...n, args: n.args.map(f) }
    case "ColorOp":
      return { ...n, color: f(n.color) }
    case "Curve":
      return { ...n, input: f(n.input), base: n.base && f(n.base), stops: n.stops.map(([z, o]) => [z, f(o)] as const) }
    case "Match":
      return { ...n, input: f(n.input), cases: n.cases.map(([k, o]) => [k, f(o)] as const), fallback: f(n.fallback) }
    case "Case":
      return { ...n, branches: n.branches.map(([c, o]) => [f(c), f(o)] as const), fallback: f(n.fallback) }
    default:
      return n
  }
}

type Reads = { feature: boolean; zoom: boolean; runtime: boolean }

/** What a subtree reads: feature data, the zoom, or runtime values (state, status). */
export const reads = (n: Node): Reads => {
  const out: Reads = { feature: false, zoom: false, runtime: false }
  const go = (m: Node): void => {
    if (m._tag === "Get" || m._tag === "Derived") out.feature = true
    else if (m._tag === "Zoom") out.zoom = true
    else if (m._tag === "State" || m._tag === "Status") out.runtime = true
    children(m).forEach(go)
  }
  go(n)
  return out
}

/** Reads feature data and nothing that changes after the tile is made: the same test as `Split`'s cut. */
const featureOnly = (n: Node) => {
  const r = reads(n)
  return r.feature && !r.zoom && !r.runtime
}

/** Replace each maximal feature-only subtree with a read of a column. */
const cut = (n: Node, source: string, columns: Array<Column>): Node => {
  if (featureOnly(n)) {
    const name = `__v${columns.length}`
    columns.push({ name, node: n })
    return { _tag: "Get", source, field: name }
  }
  return mapChildren(n, (c) => cut(c, source, columns))
}

const lit = (value: unknown): Node => ({ _tag: "Lit", value })
const add = (a: Node, b: Node): Node => ({ _tag: "Call", op: "+", args: [a, b] })
const mul = (a: Node, b: Node): Node => ({ _tag: "Call", op: "*", args: [a, b] })
const gt = (a: Node, b: Node): Node => ({ _tag: "Call", op: ">", args: [a, b] })
const and = (a: Node | undefined, b: Node | undefined): Node | undefined =>
  a && b ? { _tag: "Call", op: "all", args: [a, b] } : a ?? b

/** MapLibre's hit width: a circle's radius plus its stroke; half a line's width (with a gap, half of gap + 2 × width). */
const reachOf = (layer: Layer.Layer): Node => {
  const p = layer.paint
  if (layer.type === "circle") return add(p["circle-radius"] ?? lit(5), p["circle-stroke-width"] ?? lit(0))
  const width = p["line-width"] ?? lit(1)
  const gap = p["line-gap-width"]
  if (!gap) return mul(width, lit(0.5))
  return { _tag: "Case", branches: [[gt(gap, lit(0)), mul(add(gap, mul(width, lit(2))), lit(0.5))]], fallback: mul(width, lit(0.5)) }
}

/** A canonical text form of a node: closures print by name, state and status by key. */
export const print = (n: Node): string => {
  switch (n._tag) {
    case "Lit":
      return JSON.stringify(n.value) ?? "null"
    case "Zoom":
      return "zoom"
    case "Get":
      return `get(${n.field})`
    case "Derived":
      return `derived(${n.name ?? n.field})`
    case "State":
      return `state(${n.key.name})`
    case "Status":
      return `status(${n.status.name})`
    case "Token":
      return `token(${n.token})`
    case "ColorOp":
      return `${n.op}(${print(n.color)},${n.amount})`
    case "Call":
      return `${n.op}(${n.args.map(print).join(",")})`
    case "Curve":
      return `${n.kind}(${print(n.input)};${n.base ? print(n.base) : ""};${n.stops.map(([z, o]) => `${z}:${print(o)}`).join(",")})`
    case "Match":
      return `match(${print(n.input)};${n.cases.map(([k, o]) => `${JSON.stringify(k)}:${print(o)}`).join(",")};${print(n.fallback)})`
    case "Case":
      return `case(${n.branches.map(([c, o]) => `${print(c)}?${print(o)}`).join(",")};${print(n.fallback)})`
  }
}

/** FNV-1a over UTF-16 code units, two 32-bit lanes with different seeds: 16 hex digits. */
export const hash = (s: string): string => {
  let a = 0x811c9dc5
  let b = 0x01000193 ^ 0x5bd1e995
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul(b ^ c, 0x01000193 + 0x200)
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0")
}

export const make = (style: Style.Style<string>, options: Options = {}): Spec => {
  const wanted = options.layers && new Set(options.layers)
  const layers: Array<PickLayer> = []
  for (const l of style.layers) {
    if (l._tag !== "Layer" || !l.source || (l.type !== "circle" && l.type !== "line")) continue
    if (wanted && !wanted.has(l.id)) continue
    const source = l.source.id
    const columns: Array<Column> = []
    const vis = l.visibleWhen
    const runtime = vis !== undefined && reads(vis).runtime
    layers.push({
      id: l.id,
      kind: l.type,
      source,
      idField: l.source.idField,
      reach: reachOf(l),
      keep: and(l.filter, runtime ? undefined : vis),
      visible: runtime ? cut(vis, source, columns) : undefined,
      columns,
      minzoom: l.minzoom,
      maxzoom: l.maxzoom
    })
  }
  if (wanted) {
    const missing = [...wanted].filter((id) => !layers.some((l) => l.id === id))
    if (missing.length) throw new Error(`not pickable (no such circle or line layer with a source): ${missing.join(", ")}`)
  }
  const depth = options.depth ?? 4
  const text = JSON.stringify({
    depth,
    layers: layers.map((l) => [
      l.id,
      l.kind,
      l.source,
      l.idField,
      print(l.reach),
      l.keep && print(l.keep),
      l.columns.map((c) => `${c.name}=${print(c.node)}`),
      l.minzoom,
      l.maxzoom
    ])
  })
  return { layers, depth, hash: hash(text) }
}

/** The source ids the spec's layers read: each is a tile layer some tileset carries. */
export const sources = (spec: Spec): ReadonlyArray<string> => [...new Set(spec.layers.map((l) => l.source))]
