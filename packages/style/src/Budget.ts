/**
 * A device budget, and an estimate of what a compiled style costs against it.
 *
 * ```ts
 * Compile.compile(style, { budget: Budget.ax333.hard, hints: { features: { stops: 600, routes: 12 } } })
 * // report.budget: per layer and in total, each limit "pass" or "over", with the reason
 * ```
 *
 * The estimates are formulas over the compiled style and data-size hints, not
 * measurements. Each formula is in `formulas` (shown by the demo) with the
 * measured numbers it was fitted on or checked against; `test/budget.test.ts`
 * re-checks them against the repository's bench JSON and the PocketJS toys.
 *
 * Two cost models:
 * - `maplibre`: MapLibre GL JS or Native. Data is tiled; every layer is drawn
 *   once per tile in view; a state change that a data-driven property reads
 *   re-evaluates every feature of its source in the worker.
 * - `node-tree`: a retained node per feature (and per line segment), as
 *   PocketJS draws (docs/pocketjs.md, toy 1). Zoom is drawn at discrete levels,
 *   so the report carries the zoom error between levels.
 */
import type { Compiled } from "./Compile.ts"
import { deps, type Node, walk } from "./internal/node.ts"
import type { Layer } from "./Layer.ts"
import type { Style } from "./Style.ts"
import * as ZoomError from "./ZoomError.ts"

// ── the value ────────────────────────────────────────────────────────────────

/** Limits a device or renderer allows. A missing limit is not checked. */
export interface Limits {
  /** Live renderer objects: PocketJS nodes (node-tree), or nothing meaningful for MapLibre. */
  readonly nodes?: number
  /** Draw calls in a frame showing the whole viewport. */
  readonly drawCalls?: number
  /** Resident bytes for the style's data (and nodes). */
  readonly memoryBytes?: number
  /** Bytes in the busiest vector tile of a source. */
  readonly bytesPerTile?: number
  /** Renderer operations in the frame of one interaction (a state change, a status change, a theme, a pan, a level change). */
  readonly opsPerChange?: number
  /** Renderer operations in a frame where nothing changes. */
  readonly opsPerIdleFrame?: number
  /** Estimated time for one state change to reach the screen, in ms. */
  readonly msPerChange?: number
  /** Worst relative size error between drawn zoom levels (0.25 = 25%). Discrete-level models only. */
  readonly zoomError?: number
}

export type Model = "maplibre" | "node-tree"

export interface Budget {
  readonly _tag: "Budget"
  readonly name: string
  readonly model: Model
  readonly limits: Limits
  /** For discrete-level models: the levels drawn. Default `[10, 16]`, step 1. */
  readonly levels?: { readonly from: number; readonly to: number; readonly step: number }
  /** Where each figure comes from. */
  readonly source: string
}

type Exact<T, Shape> = T & Record<Exclude<keyof T, keyof Shape>, never>

/** A budget. Unknown limit names are a type error, so a typo can't silently disable a check. */
export const make = <const L extends Limits>(options: {
  readonly name: string
  readonly model: Model
  readonly limits: Exact<L, Limits>
  readonly levels?: Budget["levels"]
  readonly source: string
}): Budget => ({ _tag: "Budget", ...options })

/** The same budget with some limits changed (or added). */
export const extend = <const L extends Limits>(base: Budget, name: string, limits: Exact<L, Limits>, source = "chosen"): Budget => ({
  ...base,
  name,
  limits: { ...base.limits, ...limits },
  source: `${base.source}; ${Object.keys(limits).join(", ")}: ${source}`
})

const MiB = 1024 * 1024

/**
 * PocketJS's AX333 benchmark gates, which an app must pass on a real 333 MHz
 * PSP: operations per idle frame, operations per active frame, live nodes
 * (`ax333/lib/difficulty.ts`, `DIFFICULTY_PRESETS`, read 2026-12-09), and the
 * PSP's 8 MB arena (`ax333/README.md`). See docs/pocketjs.md, "AX333 states a
 * device budget in three numbers".
 */
export const ax333 = {
  standard: make({
    name: "AX333 standard (PSP)",
    model: "node-tree",
    limits: { opsPerIdleFrame: 12, opsPerChange: 220, nodes: 400, memoryBytes: 8 * MiB },
    source: "pocket-nexus/ax333 lib/difficulty.ts (12 / 220 / 400); 8 MB arena (ax333/README.md)"
  }),
  hard: make({
    name: "AX333 hard (PSP)",
    model: "node-tree",
    limits: { opsPerIdleFrame: 1, opsPerChange: 25, nodes: 145, memoryBytes: 8 * MiB },
    source: "pocket-nexus/ax333 lib/difficulty.ts (1 / 25 / 145); 8 MB arena (ax333/README.md)"
  }),
  extreme: make({
    name: "AX333 extreme (PSP)",
    model: "node-tree",
    limits: { opsPerIdleFrame: 0, opsPerChange: 18, nodes: 125, memoryBytes: 8 * MiB },
    source: "pocket-nexus/ax333 lib/difficulty.ts (0 / 18 / 125); 8 MB arena (ax333/README.md)"
  })
} as const

/** A handheld: AX333's hard gate, plus a zoom error limit (chosen: a quarter). */
export const handheld = extend(ax333.hard, "Handheld (AX333 hard + 25% zoom error)", { zoomError: 0.25 })

/**
 * A browser map. `msPerChange: 100` is the RAIL model's response budget
 * (web.dev/rail: respond within 100 ms); `bytesPerTile: 500_000` is
 * tippecanoe's default `--maximum-tile-bytes`, the usual ceiling for a vector
 * tile.
 */
export const web = make({
  name: "Web (RAIL response, tippecanoe tile size)",
  model: "maplibre",
  limits: { msPerChange: 100, bytesPerTile: 500_000 },
  source: "RAIL 100 ms response (web.dev/rail); tippecanoe --maximum-tile-bytes default 500000"
})

// ── hints ────────────────────────────────────────────────────────────────────

/** Data sizes the estimate needs. Only `features` is required. */
export interface Hints {
  /** Features per source id. A source without a count is estimated at 0 and noted. */
  readonly features: Readonly<Record<string, number>>
  /** Vertices per feature of a line or polygon source. Default 2. */
  readonly vertices?: Readonly<Record<string, number>>
  /** Distinct values of a field, per source: `{ stops: { route: 12 } }`. For node-tree visibility groups. */
  readonly distinct?: Readonly<Record<string, Readonly<Record<string, number>>>>
  /** One representative GeoJSON feature per source: its JSON size and its properties (for zoom error). */
  readonly sample?: Readonly<Record<string, { readonly geometry: unknown; readonly properties: object }>>
  /** Each source's extent `[west, south, east, north]`, for features per tile. */
  readonly extent?: Readonly<Record<string, readonly [number, number, number, number]>>
  /** Busiest-tile density over the mean (1: uniform). The demo's radial network measures about 4.5. */
  readonly peak?: Readonly<Record<string, number>>
  /** Zoom for tile estimates. Default 14. */
  readonly zoom?: number
  /** Viewport in CSS pixels. Default `[1200, 800]`. */
  readonly viewport?: readonly [number, number]
}

// ── formulas ─────────────────────────────────────────────────────────────────

/**
 * Every constant below, with what it was fitted on and checked against.
 * `test/budget.test.ts` repeats each check.
 */
export const constants = {
  /** MapLibre worker time to re-evaluate one feature after a state change. */
  workerUsPerFeature: 6.5,
  /** Node-tree: wasm heap per node, and the heap with no nodes. */
  nodeBytes: 3 * 1024,
  nodeBaseBytes: 0.7 * MiB,
  /** Node-tree: operations to rebuild the tree at a new level, per node and fixed. */
  rebuildOpsPerNode: 5,
  rebuildOpsBase: 2_000,
  /** MVT bytes per point feature, and per field it carries. */
  mvtFeatureBytes: 10,
  mvtFieldBytes: 8,
  mvtVertexBytes: 3,
  /** MapLibre's GeoJSON tiles are 512 px. */
  tilePixels: 512
} as const

export interface Formula {
  readonly quantity: string
  readonly model: Model | "both"
  readonly formula: string
  readonly checked: string
}

export const formulas: ReadonlyArray<Formula> = [
  {
    quantity: "msPerChange",
    model: "maplibre",
    formula: "features of the sources whose data-driven properties or filters read the key × 6.5 µs (worker re-evaluation)",
    checked: "fitted: 325 ms per route filter at 50k stops (docs/ideas.md, profile). Predicts 1,300 ms at 200k; measured 1,193 (gpu-tiers): +9%"
  },
  {
    quantity: "opsPerChange (state, status)",
    model: "maplibre",
    formula: "the calls the compiler lists in report.target (exact: the runtime makes these calls)",
    checked: "exact: test/target.test.ts and the Targets smoke run record the same calls"
  },
  {
    quantity: "bytesPerTile",
    model: "maplibre",
    formula: "busiest-tile features × (10 B + 8 B × fields kept + 3 B × vertices); busiest-tile features = features × min(1, tile area / extent area × peak); fields kept = fields the style reads + the id",
    checked: "fitted on raw tiles (6 fields: 56–59 B a point at 10k and 50k, z10–14, bench-tiles.json); derived tiles (7 fields) predict 66 B, measured 70 (−6%). peak 4.5 for the demo (fitted at 10k): 335 vs 335 features per z14 tile at 10k, 1,695 vs 1,674 at 50k (+1%). Line bytes not checked"
  },
  {
    quantity: "memoryBytes",
    model: "maplibre",
    formula: "Σ sources: features × JSON length of the sample feature (the GeoJSON MapLibre is handed; its worker copy and buckets are not counted)",
    checked: "bench-tiles.json geojsonBytes: 2,030,328 vs 2,058,198 at 10k stops (−1%), 10,070,328 vs 10,377,229 at 50k (−3%)"
  },
  {
    quantity: "drawCalls",
    model: "maplibre",
    formula: "compiled layers with a source × tiles in view ((⌈w/512⌉ + 1) × (⌈h/512⌉ + 1)) + 1 per background",
    checked: "not checked: no draw-call count is measured in this repository"
  },
  {
    quantity: "nodes",
    model: "node-tree",
    formula: "per layer: features (circle, symbol, fill), features × (vertices − 1) (line), 1 (background); + one group per visibility class of a state-reading visibleWhen; + 1 (the world node)",
    checked: "PocketJS toy 1: 1 + 936 + 600 + 36 + 1 = 1,574 nodes (budget.json), exact"
  },
  {
    quantity: "memoryBytes",
    model: "node-tree",
    formula: "0.7 MiB + 3 KiB × nodes",
    checked: "PocketJS toy 1: 5.3 / 9.4 / 33.6 MB at 600 / 2,000 / 10,000 stops; the formula gives 5.3 / 9.4 / 32.9 MiB (within 3%)"
  },
  {
    quantity: "opsPerChange",
    model: "node-tree",
    formula: "state: visibility groups of the layers whose visibleWhen reads it (+1 loadStyles if another property reads it); status: 1; theme: 1; pan: 3; level change: 5 × nodes + 2,000",
    checked: "PocketJS toy 1: route filter 36, hover + select 2, theme 1, pan 3; rebuild 9,667 / 16,667 / 56,667 ops at 600 / 2,000 / 10,000 stops, formula +2.1% / +1.2% / +0.4%"
  },
  {
    quantity: "opsPerIdleFrame",
    model: "both",
    formula: "0: nothing is sent to the renderer when nothing changes",
    checked: "PocketJS toy 1 (0 ops idle); MapLibre's own per-frame work is not an op here"
  },
  {
    quantity: "drawCalls",
    model: "node-tree",
    formula: "one draw-list operation per node",
    checked: "not checked: the toys counted core operations, not draw-list entries"
  },
  {
    quantity: "zoomError",
    model: "node-tree",
    formula: "max over levels L and z in [L, L + step] of |v(L) · 2^(z − L) / v(z) − 1| (ZoomError.ts)",
    checked: "PocketJS toy 1 sampled 62.3 / 58.9 / 56.1% at z12.95 for the demo's casing, lines and stops; ZoomError.errorAt gives the same at z12.95"
  }
]

// ── estimates ────────────────────────────────────────────────────────────────

export interface Estimate {
  readonly nodes?: number
  readonly drawCalls?: number
  readonly memoryBytes?: number
  readonly bytesPerTile?: number
  readonly opsPerChange?: number
  readonly opsPerIdleFrame?: number
  readonly msPerChange?: number
  readonly zoomError?: number
}

export type Status = "pass" | "over"

export interface Check {
  readonly limit: keyof Limits
  readonly value: number
  readonly max: number
  readonly status: Status
  /** Why, in words: what makes the number, and by how much it is over. */
  readonly reason: string
}

export interface LayerEstimate {
  readonly id: string
  readonly source: string | undefined
  readonly features: number
  readonly estimate: Estimate
  readonly checks: ReadonlyArray<Check>
  readonly status: Status
}

export interface Interaction {
  readonly name: string
  readonly ops: number
  /** Only for state changes on the maplibre model. */
  readonly ms?: number
  readonly how: string
}

export interface Report {
  readonly budget: Budget
  readonly layers: ReadonlyArray<LayerEstimate>
  readonly interactions: ReadonlyArray<Interaction>
  /** Discrete-level models: worst size error per zoom-dependent property. */
  readonly zoom: ReadonlyArray<ZoomError.PropertyError>
  readonly total: Estimate
  readonly checks: ReadonlyArray<Check>
  readonly status: Status
  /** Hints the estimate wanted and didn't get. */
  readonly missing: ReadonlyArray<string>
}

const fmt = (limit: keyof Limits, v: number): string =>
  limit === "memoryBytes" || limit === "bytesPerTile"
    ? v >= MiB ? `${(v / MiB).toFixed(1)} MiB` : v >= 1024 ? `${(v / 1024).toFixed(1)} KiB` : `${Math.round(v)} B`
    : limit === "zoomError" ? `${(v * 100).toFixed(0)}%`
    : limit === "msPerChange" ? `${v.toFixed(0)} ms`
    : Math.round(v).toLocaleString("en")

const check = (limits: Limits, estimate: Estimate, why: Partial<Record<keyof Limits, string>>): Array<Check> =>
  (Object.keys(limits) as Array<keyof Limits>).flatMap((limit) => {
    const max = limits[limit]
    const value = estimate[limit]
    if (max === undefined || value === undefined) return []
    const status: Status = value <= max ? "pass" : "over"
    const ratio = max === 0 ? "" : ` (${(value / max).toFixed(1)}×)`
    return [{
      limit,
      value,
      max,
      status,
      reason: `${fmt(limit, value)} ${status === "pass" ? "≤" : ">"} ${fmt(limit, max)}${status === "over" ? ratio : ""}${why[limit] ? `: ${why[limit]}` : ""}`
    }]
  })

const sourceOfSpec = (l: { readonly source?: unknown }): string | undefined => (typeof l.source === "string" ? l.source : undefined)

/** Feature fields a node reads, as `source.field`. */
const fieldsRead = (n: Node | undefined): ReadonlyArray<readonly [string, string]> => {
  const out = new Map<string, readonly [string, string]>()
  if (n) walk(n, (m) => (m._tag === "Get" || m._tag === "Derived") && void out.set(`${m.source}.${m.field}`, [m.source, m.field]))
  return [...out.values()]
}

const stateKeysOf = (n: Node | undefined): ReadonlySet<string> => {
  const out = new Set<string>()
  if (n) walk(n, (m) => m._tag === "State" && void out.add(m.key.name))
  return out
}

/**
 * The budget section of the cost report. `Compile.compile(style, { budget, hints })`
 * calls this; it can also run on any compiled style.
 */
export const estimate = (compiled: Compiled, style: Style<string>, budget: Budget, hints: Hints): Report => {
  const missing = new Set<string>()
  const count = (source: string | undefined) => {
    if (!source) return 0
    const n = hints.features[source]
    if (n === undefined) missing.add(`features.${source}`)
    return n ?? 0
  }
  const vertices = (source: string) => hints.vertices?.[source] ?? 2
  const layers = style.layers.filter((l): l is Layer<string> => l._tag === "Layer")
  const sourceIds = [...compiled.sources.keys()]
  const [w, h] = hints.viewport ?? [1200, 800]
  const zoom = hints.zoom ?? 14
  const c = constants

  // Per source, shared by the two models
  const jsonBytes = (source: string) => {
    const s = hints.sample?.[source]
    if (!s) missing.add(`sample.${source}`)
    return s ? JSON.stringify({ type: "Feature", ...s }).length : 0
  }
  const geometryOf = (source: string) => compiled.sources.get(source)?.source.geometry
  const busiestTile = (source: string): number => {
    const n = count(source)
    const e = hints.extent?.[source]
    if (!e) {
      missing.add(`extent.${source}`)
      return n
    }
    const span = 360 / 2 ** zoom
    const tileArea = span * span * Math.cos(((e[1] + e[3]) / 2) * (Math.PI / 180))
    const area = Math.max(1e-12, (e[2] - e[0]) * (e[3] - e[1]))
    return Math.min(n, n * Math.min(1, (tileArea / area) * (hints.peak?.[source] ?? 1)))
  }
  const tileBytes = (source: string) => {
    const src = compiled.sources.get(source)!.source
    const kept = new Set([...(compiled.report.fields[source] ?? []), src.idField]).size
    const geometry = geometryOf(source) === "Point" ? 0 : c.mvtVertexBytes * vertices(source)
    return busiestTile(source) * (c.mvtFeatureBytes + c.mvtFieldBytes * kept + geometry)
  }

  const interactions: Array<Interaction> = []
  const perLayer: Array<{ id: string; source: string | undefined; features: number; estimate: Estimate; why: Partial<Record<keyof Limits, string>> }> = []
  let zoomErrors: ReadonlyArray<ZoomError.PropertyError> = []
  const total: { -readonly [K in keyof Estimate]: Estimate[K] } = { opsPerIdleFrame: 0 }

  if (budget.model === "maplibre") {
    const tiles = (Math.ceil(w / c.tilePixels) + 1) * (Math.ceil(h / c.tilePixels) + 1)
    for (const l of compiled.spec.layers) {
      const source = sourceOfSpec(l as { source?: unknown })
      const features = count(source)
      const drawCalls = source ? tiles : 1
      perLayer.push({
        id: l.id,
        source,
        features,
        estimate: { drawCalls, ...(source ? { bytesPerTile: tileBytes(source) } : {}) },
        why: { drawCalls: source ? `one per tile in view (${tiles})` : "one quad", bytesPerTile: `busiest ${source} tile at z${zoom}` }
      })
    }
    total.drawCalls = perLayer.reduce((s, l) => s + (l.estimate.drawCalls ?? 0), 0)
    total.memoryBytes = sourceIds.reduce((s, id) => s + count(id) * jsonBytes(id), 0)
    total.bytesPerTile = Math.max(0, ...sourceIds.map(tileBytes))

    // A state change: the runtime's calls, and the worker re-evaluating every feature of each source that reads it.
    for (const s of compiled.report.state) {
      const calls = compiled.report.target.state.find((x) => x.key === s.key)?.calls.length ?? 0
      const readers = new Set(s.readBy.map((r) => r.split(".")[0]!.split("::")[0]!))
      const sources = [...new Set(compiled.spec.layers.filter((l) => readers.has(l.id)).map((l) => sourceOfSpec(l as { source?: unknown })).filter((x): x is string => !!x))]
      const features = sources.reduce((n, id) => n + count(id), 0)
      const ms = s.cost === "uniform" ? 0 : (features * c.workerUsPerFeature) / 1000
      interactions.push({
        name: `setState(${s.key})`,
        ops: calls,
        ms,
        how: s.cost === "uniform"
          ? "uniform: constant paint values only"
          : `${s.cost}: ${features.toLocaleString("en")} features of ${sources.join(", ")} re-evaluated in the worker`
      })
    }
    for (const s of compiled.report.target.status) {
      interactions.push({ name: `setStatus(${s.source})`, ops: s.calls.length, how: s.calls.join(", ") })
    }
  } else {
    for (const layer of layers) {
      const source = layer.source?.id
      const features = count(source)
      const own = layer.type === "background" ? 1 : layer.type === "line" ? features * Math.max(1, vertices(source!) - 1) : features
      let groups = 0
      if (layer.visibleWhen && deps(layer.visibleWhen).has("state")) {
        groups = fieldsRead(layer.visibleWhen).reduce((p, [src, field]) => {
          const d = hints.distinct?.[src]?.[field]
          if (d === undefined) missing.add(`distinct.${src}.${field}`)
          return p * (d ?? 1)
        }, 1)
      }
      const nodes = own + groups
      perLayer.push({
        id: layer.id,
        source,
        features,
        estimate: { nodes, drawCalls: nodes, memoryBytes: nodes * c.nodeBytes },
        why: {
          nodes: layer.type === "line"
            ? `${features} features × ${vertices(source!) - 1} segments${groups ? ` + ${groups} groups` : ""}`
            : `${own} ${layer.type === "background" ? "node" : "features"}${groups ? ` + ${groups} groups` : ""}`,
          memoryBytes: "3 KiB a node"
        }
      })
    }
    total.nodes = perLayer.reduce((s, l) => s + (l.estimate.nodes ?? 0), 0) + 1
    total.drawCalls = total.nodes
    total.memoryBytes = c.nodeBaseBytes + total.nodes * c.nodeBytes

    const keys = new Set(layers.flatMap((l) => [...stateKeysOf(l.visibleWhen)]))
    for (const key of [...keys].sort()) {
      const viaVisibility = layers.filter((l) => stateKeysOf(l.visibleWhen).has(key))
      const groups = viaVisibility.reduce((s, l) => s + (perLayer.find((p) => p.id === l.id)!.estimate.nodes! - count(l.source?.id) * (l.type === "line" ? Math.max(1, vertices(l.source!.id) - 1) : 1)), 0)
      const other = layers.some((l) => [...Object.values(l.paint), ...Object.values(l.layout)].some((n) => stateKeysOf(n).has(key)))
      interactions.push({
        name: `setState(${key})`,
        ops: groups + (other ? 1 : 0),
        how: `one display write per visibility group (${groups})${other ? " + a rebaked style table" : ""}`
      })
    }
    for (const s of compiled.report.target.status) interactions.push({ name: `setStatus(${s.source})`, ops: 1, how: "setFocus / setActive on one node" })
    interactions.push({ name: "theme", ops: 1, how: "loadStyles: one table" })
    interactions.push({ name: "pan or zoom inside a level", ops: 3, how: "three hot props on the world node" })
    interactions.push({
      name: "level change",
      ops: c.rebuildOpsPerNode * total.nodes + c.rebuildOpsBase,
      how: "the tree is rebuilt: 5 ops a node + 2,000"
    })

    // zoom-dependent sizes that read feature fields are evaluated on the sample
    for (const l of layers) {
      const src = l.source?.id
      if (src && !hints.sample?.[src] && Object.values(l.paint).some((n) => deps(n).has("zoom") && deps(n).has(`feature:${src}`))) {
        missing.add(`sample.${src}`)
      }
    }
    const lv = budget.levels ?? { from: 10, to: 16, step: 1 }
    zoomErrors = ZoomError.compute(style, {
      levels: [lv.from, lv.to],
      step: lv.step,
      mode: "scale",
      features: Object.fromEntries(Object.entries(hints.sample ?? {}).map(([k, v]) => [k, v.properties]))
    })
    total.zoomError = Math.max(0, ...zoomErrors.map((z) => z.worst))
  }

  const worst = interactions.reduce<Interaction | undefined>((m, i) => (!m || i.ops > m.ops ? i : m), undefined)
  if (worst) total.opsPerChange = worst.ops
  const slowest = interactions.filter((i) => i.ms !== undefined).reduce<Interaction | undefined>((m, i) => (!m || i.ms! > m.ms! ? i : m), undefined)
  if (slowest) total.msPerChange = slowest.ms!

  const layerReports: Array<LayerEstimate> = perLayer.map((l) => {
    const checks = check(budget.limits, l.estimate, l.why)
    return { ...l, checks, status: checks.some((x) => x.status === "over") ? "over" : "pass" }
  })
  const topZoom = zoomErrors.reduce<ZoomError.PropertyError | undefined>((m, z) => (!m || z.worst > m.worst ? z : m), undefined)
  const checks = check(budget.limits, total, {
    nodes: "all layers + the world node",
    drawCalls: budget.model === "maplibre" ? "every layer in every tile in view" : "one per node",
    memoryBytes: budget.model === "maplibre" ? "the GeoJSON handed to the map" : "wasm heap for the node tree",
    bytesPerTile: `busiest tile at z${zoom}`,
    opsPerChange: worst ? `${worst.name}: ${worst.how}` : "",
    opsPerIdleFrame: "nothing is sent when nothing changes",
    msPerChange: slowest ? `${slowest.name}: ${slowest.how}` : "",
    zoomError: topZoom ? `${topZoom.layer} ${topZoom.property} at z${topZoom.at.toFixed(2)}` : ""
  })
  return {
    budget,
    layers: layerReports,
    interactions,
    zoom: zoomErrors,
    total,
    checks,
    status: checks.some((x) => x.status === "over") ? "over" : "pass",
    missing: [...missing].sort()
  }
}
