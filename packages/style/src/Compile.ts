/**
 * The MapLibre interpreter: turns a `Style` into style JSON plus the host-side
 * pieces MapLibre can't express (derived fields, state schemas), and a report
 * of what each runtime change will cost.
 *
 * Passes, per property: fold static parts (theme tokens, colour maths,
 * constant arithmetic) → hoist zoom curves to the top (a MapLibre rule) →
 * emit JSON.
 */
import type {
  ExpressionSpecification,
  LayerSpecification,
  SourceSpecification,
  StyleSpecification
} from "@maplibre/maplibre-gl-style-spec"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Color from "./internal/color.ts"
import { children, deps, lit, mapChildren, type Node, walk } from "./internal/node.ts"
import { defaults, type Layer, type LayerType, opacityProperties, readableName } from "./Layer.ts"
import { type AnySource, derivedProperty } from "./Source.ts"
import type { StateKey } from "./State.ts"
import type { Style } from "./Style.ts"
import { type Palette, Theme } from "./Theme.ts"

export class CompileError extends Data.TaggedError("CompileError")<{
  readonly layer: string
  readonly property: string
  readonly message: string
}> {}

export interface Derivation {
  readonly field: string
  readonly property: string
  readonly fn: (properties: any) => unknown
}

export interface CompiledSource {
  readonly source: AnySource
  readonly derivations: ReadonlyArray<Derivation>
}

export interface LayerReport {
  readonly id: string
  readonly type: string
  readonly source: string | undefined
  /** Rewrites the compiler made, in words. */
  readonly notes: ReadonlyArray<string>
}

export interface StateReport {
  readonly key: string
  /** `layer.property` pairs that read the key. */
  readonly readBy: ReadonlyArray<string>
  /**
   * What `setState` on this key costs MapLibre:
   * - `uniform`: only constant-per-layer paint values change (cheap at any size);
   * - `per-feature`: data-driven paint values are re-evaluated for every loaded
   *   feature on the main thread (no re-tiling, but O(features));
   * - `re-tile`: a filter or layout property reads it, so its source reloads in workers.
   */
  readonly cost: "uniform" | "per-feature" | "re-tile"
}

export interface Report {
  readonly layers: ReadonlyArray<LayerReport>
  readonly state: ReadonlyArray<StateReport>
  /** Feature fields each source's layers read: everything else can be dropped from tiles. */
  readonly fields: Readonly<Record<string, ReadonlyArray<string>>>
}

export interface Compiled {
  readonly spec: StyleSpecification
  readonly sources: ReadonlyMap<string, CompiledSource>
  readonly states: ReadonlyMap<string, StateKey<string, unknown>>
  /** Layer id → its `visibleWhen`, so hit-testing can skip invisible features. */
  readonly visibility: ReadonlyMap<string, Node>
  readonly palette: Palette
  readonly report: Report
}

export interface Options {
  readonly name?: string
  /**
   * How a `visibleWhen` that reads state is lowered. `"paint"` (default): an
   * opacity switch, no re-tiling, but every feature stays drawn and is
   * re-evaluated on change. `"filter"`: a filter reading global-state, so hidden
   * features leave the tiles, at the price of a re-tile per change. Same source,
   * different cost: pick per app from the benchmark.
   */
  readonly visibleWhen?: "paint" | "filter"
  readonly transition?: { readonly duration: number; readonly delay: number }
}

/** Compile with the `Theme` from context. */
export const compile = (style: Style<string>, options: Options = {}): Effect.Effect<Compiled, CompileError, Theme> =>
  Effect.gen(function*() {
    const palette = yield* Theme
    return yield* Effect.try({
      try: () => compileSync(style, palette, options),
      catch: (e) =>
        e instanceof CompileError ? e : new CompileError({ layer: "?", property: "?", message: String(e) })
    })
  })

// ── passes ───────────────────────────────────────────────────────────────────

class Fail extends Error {}

const arithmetic: Record<string, (...xs: Array<number>) => number> = {
  "+": (a, b) => a! + b!,
  "-": (a, b) => a! - b!,
  "*": (a, b) => a! * b!,
  "/": (a, b) => a! / b!,
  min: Math.min,
  max: Math.max,
  sqrt: Math.sqrt
}

/** Resolve tokens, run colour maths, fold constant arithmetic. */
const fold = (n: Node, palette: Palette): Node => {
  const m = mapChildren(n, (c) => fold(c, palette))
  switch (m._tag) {
    case "Token": {
      const value = (palette as unknown as Record<string, unknown>)[m.token]
      if (value === undefined) throw new Fail(`theme has no token "${m.token}"`)
      return lit(value)
    }
    case "ColorOp": {
      if (m.color._tag !== "Lit") throw new Fail(`${m.op}() needs a static colour`)
      return lit(Color.apply(m.op, String(m.color.value), m.amount))
    }
    case "Call": {
      const f = arithmetic[m.op]
      if (f && m.args.every((a) => a._tag === "Lit" && typeof a.value === "number")) {
        return lit(f(...m.args.map((a) => (a as { value: number }).value)))
      }
      return m
    }
    case "Case": {
      const first = m.branches[0]
      if (m.branches.length === 1 && first && first[0]._tag === "Lit") return first[0].value ? first[1] : m.fallback
      return m
    }
    default:
      return m
  }
}

type Curve = Extract<Node, { _tag: "Curve" }>
const isZoomCurve = (n: Node): n is Curve => n._tag === "Curve" && n.input._tag === "Zoom"
const sameStops = (a: Curve, b: Curve) =>
  a.kind === b.kind && a.stops.length === b.stops.length && a.stops.every(([z], i) => z === b.stops[i]![0])

/**
 * MapLibre only accepts `["zoom"]` as the input of a top-level interpolate or
 * step. Push any operation that wraps a zoom curve into the curve's stops:
 * `x * interpolate(zoom, 10→2, 16→8)` becomes `interpolate(zoom, 10→x*2, 16→x*8)`.
 */
const hoist = (n: Node): Node => {
  const m = mapChildren(n, hoist)
  if (isZoomCurve(m)) {
    const inner = [...(m.base ? [m.base] : []), ...m.stops.map(([, o]) => o)]
    if (inner.some((o) => children(o).some(isZoomCurve) || isZoomCurve(o))) {
      throw new Fail("a zoom curve inside another zoom curve")
    }
    return m
  }
  const curves = children(m).filter(isZoomCurve)
  if (curves.length === 0) return m
  const first = curves[0]!
  if (!curves.every((c) => sameStops(c, first))) {
    throw new Fail("cannot combine zoom curves with different stops; use the same stops")
  }
  const pick = (select: (c: Curve) => Node) => mapChildren(m, (c) => (isZoomCurve(c) ? select(c) : c))
  return {
    ...first,
    base: first.base && pick((c) => c.base!),
    stops: first.stops.map(([z], i) => [z, pick((c) => c.stops[i]![1])] as const)
  }
}

const toJSON = (n: Node, top: boolean): unknown => {
  switch (n._tag) {
    case "Lit":
      return Array.isArray(n.value) && !top ? ["literal", n.value] : n.value
    case "Zoom":
      return ["zoom"]
    case "Get":
      return ["get", n.field]
    case "Derived":
      return ["get", derivedProperty(n.field)]
    case "State":
      return ["global-state", n.key.name]
    case "Status":
      return ["coalesce", ["feature-state", n.status.name], n.status.initial]
    case "Token":
    case "ColorOp":
      throw new Fail("unresolved static node")
    case "Call":
      return [n.op, ...n.args.map((a) => toJSON(a, false))]
    case "Curve":
      return n.kind === "interpolate"
        ? ["interpolate", ["linear"], toJSON(n.input, false), ...n.stops.flatMap(([z, o]) => [z, toJSON(o, false)])]
        : [
          "step",
          toJSON(n.input, false),
          toJSON(n.base!, false),
          ...n.stops.flatMap(([z, o]) => [z, toJSON(o, false)])
        ]
    case "Match":
      return [
        "match",
        toJSON(n.input, false),
        ...n.cases.flatMap(([k, o]) => [k, toJSON(o, false)]),
        toJSON(n.fallback, false)
      ]
    case "Case":
      return ["case", ...n.branches.flatMap(([c, o]) => [toJSON(c, false), toJSON(o, false)]), toJSON(n.fallback, false)]
  }
}

const usesRuntimeState = (n: Node) => [...deps(n)].some((d) => d === "state" || d.startsWith("status:"))

/**
 * `visibleWhen` that reads only feature data becomes a filter (smaller tiles).
 * One that reads state becomes a paint-only opacity switch, so toggling it is
 * a repaint, never a re-tile.
 */
const lowerVisibility = (
  layer: Layer<string>,
  strategy: "paint" | "filter"
): { layer: Layer<string>; note?: string } => {
  const cond = layer.visibleWhen
  if (!cond) return { layer }
  const statusDep = [...deps(cond)].some((d) => d.startsWith("status:"))
  if (!usesRuntimeState(cond) || (strategy === "filter" && !statusDep)) {
    if (usesRuntimeState(cond)) {
      const filter: Node = layer.filter ? { _tag: "Call", op: "all", args: [layer.filter, cond] } : cond
      return { layer: { ...layer, filter }, note: "visibleWhen reads state; strategy \"filter\" → filter (re-tiles on change)" }
    }
    const filter: Node = layer.filter ? { _tag: "Call", op: "all", args: [layer.filter, cond] } : cond
    return { layer: { ...layer, filter }, note: "visibleWhen reads only feature data → compiled to a filter" }
  }
  const paint = { ...layer.paint }
  const keys = opacityProperties[layer.type as LayerType]
  for (const key of keys) {
    const current = paint[key] ?? lit(defaults[key] ?? 1)
    paint[key] = { _tag: "Case", branches: [[cond, current]], fallback: lit(0) }
  }
  return {
    layer: { ...layer, paint },
    note: `visibleWhen reads state → compiled to ${keys.join(", ")} (repaint only, tiles untouched)`
  }
}

// ── driver ───────────────────────────────────────────────────────────────────

export const compileSync = (style: Style<string>, palette: Palette, options: Options = {}): Compiled => {
  const sources = new Map<string, { source: AnySource; derivations: Map<string, Derivation> }>()
  const states = new Map<string, StateKey<string, unknown>>()
  const stateUse = new Map<string, { readBy: Array<string>; retile: boolean; perFeature: boolean }>()
  const fields: Record<string, Set<string>> = {}
  const visibility = new Map<string, Node>()
  const layerReports: Array<LayerReport> = []
  const layers: Array<LayerSpecification> = []

  for (const original of style.layers) {
    if (original._tag === "RawLayer") {
      layers.push(original.spec)
      layerReports.push({ id: original.id, type: original.spec.type, source: undefined, notes: ["imported JSON"] })
      continue
    }
    const { layer, note } = lowerVisibility(original, options.visibleWhen ?? "paint")
    const notes: Array<string> = note ? [note] : []
    if (original.visibleWhen) visibility.set(layer.id, original.visibleWhen)

    const src = layer.source
    if (src) {
      const seen = sources.get(src.id)
      if (seen && seen.source !== src) {
        throw new CompileError({ layer: layer.id, property: "source", message: `two different sources named "${src.id}"` })
      }
      if (!seen) sources.set(src.id, { source: src, derivations: new Map() })
    }

    const emit = (section: "paint" | "layout" | "filter", key: string, node: Node): unknown => {
      const where = `${layer.id}.${section === "filter" ? "filter" : readableName(layer.type, key)}`
      try {
        walk(node, (m) => {
          if ((m._tag === "Get" || m._tag === "Derived" || m._tag === "Status") && m.source !== src?.id) {
            throw new Fail(`reads source "${m.source}" but the layer draws "${src?.id}"`)
          }
          if (m._tag === "Get" || m._tag === "Derived") {
            ;(fields[m.source] ??= new Set()).add(m.field)
          }
          if (m._tag === "Derived") {
            const derivations = sources.get(m.source)!.derivations
            const prior = derivations.get(m.field)
            if (prior && prior.fn !== m.fn) throw new Fail(`two different derivations named "${m.field}"`)
            derivations.set(m.field, { field: m.field, property: derivedProperty(m.field), fn: m.fn })
          }
          if (m._tag === "State") {
            states.set(m.key.name, m.key)
            const use = stateUse.get(m.key.name) ?? { readBy: [], retile: false, perFeature: false }
            if (!use.readBy.includes(where)) use.readBy.push(where)
            if (section !== "paint") use.retile = true
            if ([...deps(node)].some((d) => d.startsWith("feature:") || d.startsWith("status:"))) use.perFeature = true
            stateUse.set(m.key.name, use)
          }
        })
        const folded = fold(node, palette)
        const hoisted = hoist(folded)
        if (hoisted !== folded && isZoomCurve(hoisted) && !isZoomCurve(folded)) {
          notes.push(`${readableName(layer.type, key)}: zoom curve hoisted to the top level`)
        }
        return toJSON(hoisted, true)
      } catch (e) {
        if (e instanceof Fail) throw new CompileError({ layer: layer.id, property: where, message: e.message })
        throw e
      }
    }

    const section = (s: "paint" | "layout") =>
      Object.fromEntries(Object.entries(layer[s]).map(([k, n]) => [k, emit(s, k, n)]))

    const spec: Record<string, unknown> = { id: layer.id, type: layer.type }
    if (src) spec.source = src.id
    if (layer.minzoom !== undefined) spec.minzoom = layer.minzoom
    if (layer.maxzoom !== undefined) spec.maxzoom = layer.maxzoom
    if (layer.filter) spec.filter = emit("filter", "filter", layer.filter) as ExpressionSpecification
    const paint = section("paint")
    const layout = section("layout")
    if (Object.keys(paint).length) spec.paint = paint
    if (Object.keys(layout).length) spec.layout = layout
    layers.push(spec as unknown as LayerSpecification)
    layerReports.push({ id: layer.id, type: layer.type, source: src?.id, notes })
  }

  const sourceSpecs: Record<string, SourceSpecification> = { ...style.rawSources }
  for (const [id, { source }] of sources) {
    sourceSpecs[id] = { type: "geojson", data: { type: "FeatureCollection", features: [] }, promoteId: source.idField }
  }

  const spec: StyleSpecification = {
    version: 8,
    ...(options.name ? { name: options.name } : {}),
    ...(style.glyphs ? { glyphs: style.glyphs } : {}),
    ...(style.sprite ? { sprite: style.sprite } : {}),
    ...(options.transition ? { transition: options.transition } : {}),
    ...(states.size
      ? { state: Object.fromEntries([...states].map(([name, key]) => [name, { default: key.initial as any }])) }
      : {}),
    sources: sourceSpecs,
    layers
  }

  return {
    spec,
    sources: new Map(
      [...sources].map(([id, s]) => [id, { source: s.source, derivations: [...s.derivations.values()] }])
    ),
    states,
    visibility,
    palette,
    report: {
      layers: layerReports,
      state: [...stateUse].map(([key, u]) => ({ key, readBy: u.readBy, cost: u.retile ? "re-tile" : u.perFeature ? "per-feature" : "uniform" })),
      fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, [...v].sort()]))
    }
  }
}
