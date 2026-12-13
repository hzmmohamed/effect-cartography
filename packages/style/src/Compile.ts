/**
 * The MapLibre interpreter: turns a `Style` into style JSON plus the host-side
 * pieces MapLibre can't express (derived fields, state schemas), and a report
 * of what each runtime change will cost.
 *
 * Passes, per property: fold static parts (theme tokens, colour maths,
 * constant arithmetic) → hoist zoom curves to the top (a MapLibre rule) →
 * emit JSON.
 *
 * A `Target` says what the renderer supports. What it lacks is lowered before
 * the passes, and the report's `target` section lists each lowering and its
 * runtime cost:
 *
 * - no `global-state`: `Expr.state` is substituted by its current value and
 *   folded. `Runtime.setState` later re-emits only the properties that read
 *   the key (`lowered.state`) and sends them as `setPaintProperty`/`setFilter`.
 * - no `feature-state`: a layer that reads a `Status` is drawn as a base layer
 *   plus one overlay per non-initial status, split by id filters
 *   (`lowered.status`). `setStatus` moves an id between filters.
 * - no `promoteId`: the source spec drops it; `setData` puts the id field in
 *   the feature's top-level `id`.
 */
import type {
  ExpressionSpecification,
  LayerSpecification,
  SourceSpecification,
  StyleSpecification
} from "@maplibre/maplibre-gl-style-spec"
import * as Data from "effect/Data"
import * as Budget from "./Budget.ts"
import * as Effect from "effect/Effect"
import * as Evaluate from "./Evaluate.ts"
import * as Gpu from "./Gpu.ts"
import * as Color from "./internal/color.ts"
import { children, deps, lit, mapChildren, type Node, walk } from "./internal/node.ts"
import { defaults, type Layer, type LayerType, opacityProperties, readableName } from "./Layer.ts"
import { type AnySource, derivedProperty } from "./Source.ts"
import type { StateKey } from "./State.ts"
import type { Status } from "./Status.ts"
import type { Style } from "./Style.ts"
import * as Target from "./Target.ts"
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

/** One thing the compiler rewrote because the target lacks it, and what that costs at runtime. */
export interface Lowering {
  readonly capability: Target.Capability | "visibleWhen" | "gpu"
  readonly what: string
  readonly cost: string
}

export interface TargetReport {
  readonly name: string
  readonly kind: Target.Target["kind"]
  readonly lowerings: ReadonlyArray<Lowering>
  /** The map calls one `setState(key, …)` makes on this target. */
  readonly state: ReadonlyArray<{ readonly key: string; readonly calls: ReadonlyArray<string> }>
  /** The map calls one `setStatus` on this source makes, at most. */
  readonly status: ReadonlyArray<{ readonly source: string; readonly calls: ReadonlyArray<string> }>
  /** Operators some platform of the target can't parse (should be empty). */
  readonly unsupported: ReadonlyArray<string>
}

export interface Report {
  readonly layers: ReadonlyArray<LayerReport>
  readonly target: TargetReport
  /** Set when compiled with `budget`: estimates per layer and in total, each limit pass or over. */
  readonly budget?: Budget.Report
  readonly state: ReadonlyArray<StateReport>
  /** Feature fields each source's layers read: everything else can be dropped from tiles. */
  readonly fields: Readonly<Record<string, ReadonlyArray<string>>>
  /** The gpu target only: where each layer is drawn, and every subtree's binding rate. */
  readonly gpu?: GpuReport | undefined
}

export interface GpuReport {
  readonly layers: ReadonlyArray<Gpu.Decision>
  /** Layer id → its binding plan: which subtree is fed at which rate. */
  readonly bindings: Readonly<Record<string, ReadonlyArray<Gpu.BindingRow>>>
}

export interface Compiled {
  readonly spec: StyleSpecification
  readonly sources: ReadonlyMap<string, CompiledSource>
  readonly states: ReadonlyMap<string, StateKey<string, unknown>>
  /** Layer id → its `visibleWhen`, so hit-testing can skip invisible features. */
  readonly visibility: ReadonlyMap<string, Node>
  readonly palette: Palette
  readonly report: Report
  readonly target: Target.Target
  /** What the runtime needs to drive what was lowered. Empty for a target that lacks nothing. */
  readonly lowered: Lowered
  /**
   * The gpu target only: the layers drawn as custom layers (absent from
   * `spec`), with their shaders and binding plans. `Runtime.attach` adds them.
   */
  readonly gpu?: Gpu.Plan | undefined
}

/** A property the runtime re-emits when state or status changes. */
export interface Binding {
  readonly layer: string
  readonly section: "paint" | "layout" | "filter"
  /** MapLibre property name (`circle-opacity`), or `"filter"`. */
  readonly property: string
  /** The property before state substitution (status already substituted); `undefined`: no user filter. */
  readonly node: Node | undefined
  /** Filters of a status-overlay group: which ids this layer draws. */
  readonly overlay?: { readonly group: string; readonly combo: string | undefined }
}

/** A layer that reads `Status`, split for a target without feature-state. */
export interface OverlayGroup {
  /** The base layer id: draws features whose statuses are all initial. */
  readonly layer: string
  readonly source: string
  readonly idField: string
  readonly statuses: ReadonlyArray<Status<string>>
  /** Combination key (`"Hovered"`, `"Hovered+Pinned"`) → overlay layer id. */
  readonly overlays: ReadonlyMap<string, string>
  /** Layer id (base and overlays) → its filter binding. */
  readonly filters: ReadonlyMap<string, Binding>
}

export interface Lowered {
  /** State key → the properties that read it. Precomputed so `setState` touches nothing else. */
  readonly state: ReadonlyMap<string, ReadonlyArray<Binding>>
  readonly status: ReadonlyArray<OverlayGroup>
  /** The state values folded into `spec` (absent keys: their initial value). */
  readonly stateValues: Readonly<Record<string, unknown>>
}

export interface Options {
  readonly name?: string
  /**
   * How a `visibleWhen` that reads state is lowered. `"paint"` (default): an
   * opacity switch, no re-tiling, but every feature stays drawn and is
   * re-evaluated on change. `"filter"`: a filter reading global-state, so hidden
   * features leave the tiles, at the price of a re-tile per change. Same source,
   * different cost: pick per app from the benchmark. Default: the target's
   * `visibleWhen` (`"paint"` for every preset).
   */
  readonly visibleWhen?: "paint" | "filter"
  readonly transition?: { readonly duration: number; readonly delay: number }
  /** The renderer to compile for. Default `Target.maplibreGL(6)`: nothing is lowered. */
  readonly target?: Target.Target
  /**
   * Current state values, for a target without global-state: they are folded
   * into the spec. Missing keys use their initial value.
   */
  readonly state?: Readonly<Record<string, unknown>>
  /** A device budget to estimate against; adds `report.budget`. */
  readonly budget?: Budget.Budget
  /** Data sizes for the budget estimate (feature counts per source, …). */
  readonly hints?: Budget.Hints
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
const fold = (n: Node, palette: Palette, logic = false): Node => {
  const m = mapChildren(n, (c) => fold(c, palette, logic))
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
      return logic ? foldLogic(m) : m
    }
    case "Case": {
      // drop branches that can't fire; a branch that always fires ends the case
      const branches = m.branches.filter(([c]) => !(c._tag === "Lit" && !c.value))
      const first = branches[0]
      if (!first) return m.fallback
      if (first[0]._tag === "Lit") return first[1]
      return branches.length === m.branches.length ? m : { ...m, branches }
    }
    case "Match": {
      if (m.input._tag !== "Lit") return m
      const v = m.input.value
      return m.cases.find(([k]) => k === v)?.[1] ?? m.fallback
    }
    default:
      return m
  }
}

/**
 * Folding comparisons and logic whose arguments are literals. Only switched
 * on once state or status became literals, so the output for a target that
 * lowers nothing is unchanged.
 */
const foldLogic = (m: Extract<Node, { _tag: "Call" }>): Node => {
  if (m.op === "any" || m.op === "all") {
    const absorbing = m.op === "any"
    if (m.args.some((a) => a._tag === "Lit" && Boolean(a.value) === absorbing)) return lit(absorbing)
    const args = m.args.filter((a) => a._tag !== "Lit")
    if (args.length === 0) return lit(!absorbing)
    if (args.length === 1) return args[0]!
    return args.length === m.args.length ? m : { ...m, args }
  }
  if (m.args.length > 0 && m.args.every((a) => a._tag === "Lit")) {
    try {
      return lit(Evaluate.node(m, {}))
    } catch {
      return m // no evaluator for the op: leave it to the renderer
    }
  }
  return m
}

/** Replace `Expr.state` reads by values: the lowering for targets without global-state. */
const substituteState = (n: Node, values: Readonly<Record<string, unknown>>): Node => {
  if (n._tag === "State") return lit(n.key.name in values ? values[n.key.name] : n.key.initial)
  return mapChildren(n, (c) => substituteState(c, values))
}

/** Replace `Expr.status` reads by fixed tags: one variant per overlay layer. */
const substituteStatus = (n: Node, tags: Readonly<Record<string, string>>): Node => {
  if (n._tag === "Status") return lit(tags[n.status.name] ?? n.status.initial)
  return mapChildren(n, (c) => substituteStatus(c, tags))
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
      return ["global-state", n.key.name] // a target without global-state substituted these already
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

// ── lowering helpers (shared with the runtime) ───────────────────────────────

const statusesOf = (nodes: ReadonlyArray<Node | undefined>): ReadonlyArray<Status<string>> => {
  const out = new Map<string, Status<string>>()
  for (const n of nodes) if (n) walk(n, (m) => m._tag === "Status" && void out.set(m.status.name, m.status))
  return [...out.values()]
}

/** Every combination of tags except all-initial, as `{ statusName: tag }`. */
const combinations = (statuses: ReadonlyArray<Status<string>>): Array<Record<string, string>> => {
  let acc: Array<Record<string, string>> = [{}]
  for (const s of statuses) acc = acc.flatMap((c) => s.tags.map((t) => ({ ...c, [s.name]: t })))
  return acc.filter((c) => statuses.some((s) => c[s.name] !== s.initial))
}

/** The overlay a feature belongs to (`undefined`: the base layer). */
export const comboKey = (
  statuses: ReadonlyArray<Status<string>>,
  current: Readonly<Record<string, string>> | undefined
): string | undefined =>
  statuses.every((s) => (current?.[s.name] ?? s.initial) === s.initial)
    ? undefined
    : statuses.map((s) => current?.[s.name] ?? s.initial).join("+")

/** substitute → fold (with logic, if anything was substituted) → hoist → JSON. */
const lowerNode = (
  node: Node,
  palette: Palette,
  stateValues: Readonly<Record<string, unknown>> | undefined,
  /** Something was substituted: fold logic too (off for a target that lowers nothing). */
  lowering: boolean
): { json: unknown; folded: Node; hoisted: Node } => {
  const substituted = stateValues ? substituteState(node, stateValues) : node
  const folded = fold(substituted, palette, lowering)
  const hoisted = hoist(folded)
  // hoisting moves literals next to each other (`3 * 2` inside a stop); a
  // lowered target folds them, the web output stays as it always was
  const final = lowering ? fold(hoisted, palette, true) : hoisted
  return { json: toJSON(final, true), folded, hoisted }
}

const idClause = (idField: string, ids: ReadonlyArray<string | number>, member: boolean): unknown => {
  const test = ["in", ["get", idField], ["literal", [...ids]]]
  return member ? test : ["!", test]
}

/**
 * Re-emit one lowered property for the current state (and, for an overlay
 * filter, the current ids). `undefined` means "no filter". The runtime calls
 * this; so does the compiler for the initial spec, so both agree.
 */
export const emitBinding = (
  compiled: Pick<Compiled, "palette" | "target" | "lowered">,
  binding: Binding,
  state: Readonly<Record<string, unknown>>,
  ids: (group: OverlayGroup, combo: string | undefined) => ReadonlyArray<string | number> = () => []
): unknown => {
  const values = compiled.target.supports["global-state"] ? undefined : state
  const own = binding.node === undefined ? undefined : lowerNode(binding.node, compiled.palette, values, values !== undefined || !compiled.target.supports["feature-state"]).json
  if (!binding.overlay) return own
  const group = compiled.lowered.status.find((g) => g.layer === binding.overlay!.group)!
  const combo = binding.overlay.combo
  const clause = combo === undefined
    ? idClause(group.idField, [...group.overlays.keys()].flatMap((k) => [...ids(group, k)]), false)
    : idClause(group.idField, ids(group, combo), true)
  if (own === undefined || own === true) return clause
  return ["all", own, clause]
}

// ── driver ───────────────────────────────────────────────────────────────────

export const compileSync = (style: Style<string>, palette: Palette, options: Options = {}): Compiled => {
  const compiled = compileStyle(style, palette, options)
  if (!options.budget) return compiled
  const budget = Budget.estimate(compiled, style, options.budget, options.hints ?? { features: {} })
  return { ...compiled, report: { ...compiled.report, budget } }
}

const compileStyle = (style: Style<string>, palette: Palette, options: Options): Compiled => {
  const target = options.target ?? Target.maplibreGL()
  if (target.kind === "gpu") return compileGpu(style, palette, options, target)
  const lowerState = !target.supports["global-state"]
  const lowerStatus = !target.supports["feature-state"]
  const stateValues: Record<string, unknown> = { ...options.state }
  const sources = new Map<string, { source: AnySource; derivations: Map<string, Derivation> }>()
  const states = new Map<string, StateKey<string, unknown>>()
  const stateUse = new Map<string, { readBy: Array<string>; retile: boolean; perFeature: boolean }>()
  const fields: Record<string, Set<string>> = {}
  const visibility = new Map<string, Node>()
  const layerReports: Array<LayerReport> = []
  const layers: Array<LayerSpecification> = []
  const stateBindings = new Map<string, Array<Binding>>()
  const groups: Array<OverlayGroup> = []
  const lowerings: Array<Lowering> = []

  for (const original of style.layers) {
    if (original._tag === "RawLayer") {
      layers.push(original.spec)
      layerReports.push({ id: original.id, type: original.spec.type, source: undefined, notes: ["imported JSON"] })
      continue
    }
    const { layer, note } = lowerVisibility(original, options.visibleWhen ?? target.visibleWhen)
    if (original.visibleWhen) visibility.set(layer.id, original.visibleWhen)

    const src = layer.source
    if (src) {
      const seen = sources.get(src.id)
      if (seen && seen.source !== src) {
        throw new CompileError({ layer: layer.id, property: "source", message: `two different sources named "${src.id}"` })
      }
      if (!seen) sources.set(src.id, { source: src, derivations: new Map() })
    }

    // Without feature-state, a layer that reads a Status becomes a base layer
    // plus one overlay per non-initial combination, each with statuses fixed.
    const statuses = lowerStatus
      ? statusesOf([...Object.values(layer.paint), ...Object.values(layer.layout), layer.filter])
      : []
    const variants: Array<{ id: string; tags: Record<string, string> | undefined; combo: string | undefined }> = [
      { id: layer.id, tags: statuses.length ? Object.fromEntries(statuses.map((s) => [s.name, s.initial])) : undefined, combo: undefined },
      ...combinations(statuses).map((tags) => {
        const combo = statuses.map((s) => tags[s.name]!).join("+")
        return { id: `${layer.id}::${combo}`, tags, combo }
      })
    ]
    const group = statuses.length && src
      ? {
        layer: layer.id,
        source: src.id,
        idField: src.idField,
        statuses,
        overlays: new Map(variants.slice(1).map((v) => [v.combo!, v.id])),
        filters: new Map<string, Binding>()
      }
      : undefined
    if (group) {
      groups.push(group)
      lowerings.push({
        capability: "feature-state",
        what: `${layer.id} reads ${statuses.map((s) => s.name).join(", ")}: drawn as the base layer plus ` +
          `${variants.length - 1} overlay layer(s) (${variants.slice(1).map((v) => v.id).join(", ")}), split by id filters`,
        cost: `setStatus: setFilter on the base layer and on the overlays the feature leaves and joins (≤ 3 calls); ` +
          `each re-buckets ${src!.id}'s tiles but doesn't re-index its GeoJSON; ${variants.length - 1} more layer(s) to draw`
      })
    }

    for (const variant of variants) {
      const notes: Array<string> = note ? [note] : []
      if (variant.combo) notes.push(`overlay of ${layer.id} for status ${variant.combo} (target has no feature-state)`)
      else if (group) notes.push(`base of a status overlay group: draws features whose status is ${statuses.map((s) => s.initial).join("+")}`)

      const prepare = (n: Node) => (variant.tags ? substituteStatus(n, variant.tags) : n)

      const emit = (section: "paint" | "layout" | "filter", key: string, original: Node): unknown => {
        const where = `${variant.id}.${section === "filter" ? "filter" : readableName(layer.type, key)}`
        const node = prepare(original)
        try {
          const keys = new Set<string>()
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
              keys.add(m.key.name)
              const use = stateUse.get(m.key.name) ?? { readBy: [], retile: false, perFeature: false }
              if (!use.readBy.includes(where)) use.readBy.push(where)
              if (section !== "paint") use.retile = true
              if ([...deps(original)].some((d) => d.startsWith("feature:") || d.startsWith("status:"))) use.perFeature = true
              stateUse.set(m.key.name, use)
            }
          })
          const binding: Binding = {
            layer: variant.id,
            section,
            property: section === "filter" ? "filter" : key,
            node,
            ...(group && section === "filter" ? { overlay: { group: group.layer, combo: variant.combo } } : {})
          }
          if (lowerState) {
            for (const k of keys) {
              const list = stateBindings.get(k) ?? []
              list.push(binding)
              stateBindings.set(k, list)
            }
          }
          const { json, folded, hoisted } = lowerNode(
            node,
            palette,
            lowerState ? stateValues : undefined,
            lowerState || variant.tags !== undefined
          )
          if (hoisted !== folded && isZoomCurve(hoisted) && !isZoomCurve(folded)) {
            notes.push(`${readableName(layer.type, key)}: zoom curve hoisted to the top level`)
          }
          if (section === "filter" && group) {
            group.filters.set(variant.id, binding)
            return emitBinding({ palette, target, lowered: { state: stateBindings, status: groups, stateValues } }, binding, stateValues)
          }
          return json
        } catch (e) {
          if (e instanceof Fail) throw new CompileError({ layer: layer.id, property: where, message: e.message })
          throw e
        }
      }

      const section = (s: "paint" | "layout") =>
        Object.fromEntries(Object.entries(layer[s]).map(([k, n]) => [k, emit(s, k, n)]))

      const spec: Record<string, unknown> = { id: variant.id, type: layer.type }
      if (src) spec.source = src.id
      if (layer.minzoom !== undefined) spec.minzoom = layer.minzoom
      if (layer.maxzoom !== undefined) spec.maxzoom = layer.maxzoom
      if (layer.filter || group) {
        const filter = layer.filter
          ? emit("filter", "filter", layer.filter)
          : emit("filter", "filter", lit(true))
        if (filter !== undefined && filter !== true) spec.filter = filter as ExpressionSpecification
      }
      const paint = section("paint")
      const layout = section("layout")
      if (Object.keys(paint).length) spec.paint = paint
      if (Object.keys(layout).length) spec.layout = layout
      layers.push(spec as unknown as LayerSpecification)
      layerReports.push({ id: variant.id, type: layer.type, source: src?.id, notes })
    }
  }

  const sourceSpecs: Record<string, SourceSpecification> = { ...style.rawSources }
  for (const [id, { source }] of sources) {
    sourceSpecs[id] = {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
      ...(target.supports.promoteId ? { promoteId: source.idField } : {})
    }
    if (!target.supports.promoteId) {
      lowerings.push({
        capability: "promoteId",
        what: `${id}: no promoteId; setData copies properties.${source.idField} to each feature's top-level id`,
        cost: "one property copy per feature per setData"
      })
    }
  }
  if (!target.supports.addProtocol) {
    for (const [id, raw] of Object.entries(style.rawSources)) {
      const urls = [...("tiles" in raw && raw.tiles ? raw.tiles : []), ...("url" in raw && raw.url ? [raw.url] : [])]
      const custom = urls.filter((u) => !/^(https?|file|asset|mbtiles|pmtiles):/.test(u))
      if (custom.length) {
        lowerings.push({
          capability: "addProtocol",
          what: `${id}: ${custom[0]} uses a custom protocol, which a native renderer can't serve from JS`,
          cost: "not lowered: serve these tiles over HTTP (e.g. @stagemap/tiles Server.handler) or bundle an mbtiles file"
        })
      }
    }
  }

  for (const key of states.keys()) if (!(key in stateValues)) stateValues[key] = states.get(key)!.initial
  if (lowerState && states.size) {
    lowerings.unshift({
      capability: "global-state",
      what: `Expr.state folded to its current value (${[...states.keys()].join(", ")}); no root state block, no global-state`,
      cost: "setState(key) re-emits only the properties that read the key: one setPaintProperty or setFilter each " +
        "(see the state table). A paint value is re-evaluated per feature; a filter re-buckets its source's tiles"
    })
  }
  const strategy = options.visibleWhen ?? target.visibleWhen
  if (target.kind === "native" && [...visibility.values()].some((n) => deps(n).has("state"))) {
    lowerings.push({
      capability: "visibleWhen",
      what: `visibleWhen reading state uses the "${strategy}" form${options.visibleWhen ? "" : " (the target's default)"}`,
      cost: strategy === "paint"
        ? "a change is setPaintProperty on the opacity properties: no re-tile; with nothing selected the case folds away"
        : "a change is one setFilter per layer: hidden features leave the tiles, the source re-buckets"
    })
  }

  const spec: StyleSpecification = {
    version: 8,
    ...(options.name ? { name: options.name } : {}),
    ...(style.glyphs ? { glyphs: style.glyphs } : {}),
    ...(style.sprite ? { sprite: style.sprite } : {}),
    ...(options.transition ? { transition: options.transition } : {}),
    ...(states.size && !lowerState
      ? { state: Object.fromEntries([...states].map(([name, key]) => [name, { default: key.initial as any }])) }
      : {}),
    sources: sourceSpecs,
    layers
  }

  const stateCalls = [...states.keys()].map((key) => ({
    key,
    calls: lowerState
      ? (stateBindings.get(key) ?? []).map((b) =>
        b.section === "filter"
          ? `setFilter(${b.layer})`
          : `${b.section === "paint" ? "setPaintProperty" : "setLayoutProperty"}(${b.layer}, ${b.property})`
      )
      : [`setGlobalStateProperty(${key})`]
  }))
  const statusCalls = [...sources.keys()].flatMap((id) => {
    const own = groups.filter((g) => g.source === id)
    const reads = lowerStatus ? own.length > 0 : layers.some((l) => "source" in l && l.source === id && JSON.stringify(l).includes("\"feature-state\""))
    if (!reads) return []
    return [{
      source: id,
      calls: lowerStatus
        ? own.flatMap((g) => [`setFilter(${g.layer})`, `setFilter(<overlay left>)`, `setFilter(<overlay joined>)`])
        : [`setFeatureState(${id})`]
    }]
  })

  return {
    spec,
    sources: new Map(
      [...sources].map(([id, s]) => [id, { source: s.source, derivations: [...s.derivations.values()] }])
    ),
    states,
    visibility,
    palette,
    target,
    lowered: { state: stateBindings, status: groups, stateValues },
    report: {
      layers: layerReports,
      state: [...stateUse].map(([key, u]) => ({ key, readBy: u.readBy, cost: u.retile ? "re-tile" : u.perFeature ? "per-feature" : "uniform" })),
      fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, [...v].sort()])),
      target: {
        name: target.name,
        kind: target.kind,
        lowerings,
        state: stateCalls,
        status: statusCalls,
        unsupported: Target.unsupportedOperators(target, layers)
      }
    }
  }
}

// ── the gpu target ───────────────────────────────────────────────────────────

/**
 * Layers the shader compiler accepts become custom layers (`compiled.gpu`);
 * the rest compile for MapLibre GL JS 6 exactly as on the web target, and the
 * runtime puts each custom layer back at its place between them. The report
 * merges both: what went where and why, and what each runtime call costs.
 */
const compileGpu = (style: Style<string>, palette: Palette, options: Options, target: Target.Target): Compiled => {
  let split: ReturnType<typeof Gpu.plan>
  try {
    split = Gpu.plan(style, target)
  } catch (e) {
    if (e instanceof Gpu.Refused) {
      throw new CompileError({ layer: e.layer, property: "target", message: `gpu target (strict): ${e.message}` })
    }
    throw e
  }
  const { plan, rest } = split
  const rested = Object.assign(Object.create(Object.getPrototypeOf(style)), { ...style, layers: rest }) as Style<string>
  const base = compileSync(rested, palette, { ...options, target: Target.maplibreGL(6) })

  const gpuIds = new Set(plan.layers.map((l) => l.id))
  const originals = style.layers.filter((l): l is Layer<string> => l._tag === "Layer" && gpuIds.has(l.id))
  const states = new Map(base.states)
  const visibility = new Map(base.visibility)
  const sources = new Map(base.sources)
  const fields: Record<string, Set<string>> = Object.fromEntries(Object.entries(base.report.fields).map(([k, v]) => [k, new Set(v)]))
  const stateUse = new Map(base.report.state.map((s) => [s.key, { ...s, readBy: [...s.readBy] }]))
  const stateCalls = new Map(base.report.target.state.map((s) => [s.key, [...s.calls]]))
  const statusCalls = new Map(base.report.target.status.map((s) => [s.source, [...s.calls]]))

  for (const layer of originals) {
    const lp = plan.layers.find((l) => l.id === layer.id)!
    if (layer.visibleWhen) visibility.set(layer.id, layer.visibleWhen)
    const src = layer.source!
    if (!sources.has(src.id)) sources.set(src.id, { source: src, derivations: [] })
    for (const n of [...Object.values(layer.paint), ...Object.values(layer.layout), layer.filter, layer.visibleWhen]) {
      if (!n) continue
      walk(n, (m) => {
        if (m._tag === "Get") (fields[m.source] ??= new Set()).add(m.field)
        if (m._tag === "State") states.set(m.key.name, m.key)
      })
    }
    for (const s of lp.state) {
      const use = stateUse.get(s.key) ?? { key: s.key, readBy: [], cost: "uniform" as const }
      use.readBy.push(...lp.bindings.filter((b) => b.binding === s.uniform).map((b) => `${layer.id}.${b.property} (gpu)`))
      stateUse.set(s.key, use)
      const calls = stateCalls.get(s.key) ?? []
      calls.push(`uniform ${layer.id}.${s.uniform}`)
      stateCalls.set(s.key, calls)
    }
    if (lp.status.length) {
      const calls = statusCalls.get(src.id) ?? []
      calls.push(`texel ${layer.id}`)
      statusCalls.set(src.id, calls)
    }
  }

  const reports = new Map(base.report.layers.map((r) => [r.id, r]))
  const layerReports: Array<LayerReport> = style.layers.map((l) => {
    const lp = plan.layers.find((g) => g.id === l.id)
    if (!lp) return reports.get(l.id)!
    const counts = new Map<string, number>()
    for (const b of lp.bindings) counts.set(b.rate, (counts.get(b.rate) ?? 0) + 1)
    return {
      id: l.id,
      type: lp.kind,
      source: lp.source,
      notes: [
        `drawn by a stagemap shader (custom layer${lp.beforeId ? ` below ${lp.beforeId}` : ", on top"})`,
        `bindings: ${[...counts].map(([r, n]) => `${n} ${r}`).join(", ")}`
      ]
    }
  })
  const fallbacks = plan.decisions.filter((d) => d.renderer === "maplibre")
  const lowerings: Array<Lowering> = [
    ...(plan.layers.length
      ? [{
        capability: "gpu" as const,
        what: `${plan.layers.map((l) => l.id).join(", ")}: compiled to shaders, drawn as MapLibre custom layers`,
        cost: "setState: one uniform per layer that reads the key; setStatus: one texel; a theme switch: uniforms; " +
          "setData: columns built once and one upload per layer. Not seen by queryRenderedFeatures: pick with @stagemap/pick Gpu.layer"
      }]
      : []),
    ...fallbacks.map((d) => ({
      capability: "gpu" as const,
      what: `${d.id} stays a MapLibre ${d.type} layer: ${d.reason}`,
      cost: "as on the web target"
    })),
    ...base.report.target.lowerings
  ]

  return {
    ...base,
    target,
    states,
    visibility,
    sources,
    gpu: { ...plan, maplibreFields: base.report.fields, maplibreZoom: Gpu.zoomRanges(base.spec.layers) },
    report: {
      layers: layerReports,
      state: [...stateUse.values()],
      fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, [...v].sort()])),
      target: {
        ...base.report.target,
        name: target.name,
        kind: target.kind,
        lowerings,
        state: [...stateCalls].map(([key, calls]) => ({ key, calls })),
        status: [...statusCalls].map(([source, calls]) => ({ source, calls }))
      },
      gpu: {
        layers: plan.decisions,
        bindings: Object.fromEntries(plan.layers.map((l) => [l.id, l.bindings]))
      }
    }
  }
}
