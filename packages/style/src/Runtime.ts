/**
 * Binds a compiled style to a live map. The map is described structurally, so
 * this package doesn't depend on maplibre-gl.
 *
 * The same `setState` / `setStatus` calls work on every `Target`: the runtime
 * reads `compiled.target` and drives what the compiler lowered. On MapLibre GL
 * JS a `setState` is one `setGlobalStateProperty`; on MapLibre Native it is a
 * `setPaintProperty` / `setFilter` per property that reads the key, with the
 * value re-emitted as literals. `Recorder.make` logs these calls, for tests
 * and for the Targets page.
 */
import { diff, type StyleSpecification } from "@maplibre/maplibre-gl-style-spec"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { type Binding, type Compiled, comboKey, emitBinding, type OverlayGroup } from "./Compile.ts"
import * as Evaluate from "./Evaluate.ts"
import * as Host from "./gpu/Host.ts"
import type { AnySource, PropertiesOf, Source } from "./Source.ts"
import type { StateKey } from "./State.ts"
import { nameOf, type Value as StatusValue } from "./Status.ts"
import * as Validation from "./Validation.ts"

export interface MapLike {
  setGlobalStateProperty(name: string, value: unknown): unknown
  setFeatureState(feature: { source: string; sourceLayer?: string; id: string | number }, state: Record<string, unknown>): unknown
  getSource(id: string): unknown
  setStyle(
    style: StyleSpecification,
    options?: {
      diff?: boolean
      transformStyle?: (previous: StyleSpecification | undefined, next: StyleSpecification) => StyleSpecification
    }
  ): unknown
  getZoom(): number
  /** Needed only by targets without global-state or feature-state (MapLibre Native); maplibre-gl has them. */
  setPaintProperty?(layer: string, name: string, value: unknown): unknown
  setLayoutProperty?(layer: string, name: string, value: unknown): unknown
  setFilter?(layer: string, filter: unknown): unknown
  /** Needed only by the gpu target, to add its custom layers; maplibre-gl has them. */
  addLayer?(layer: Host.CustomLayer, before?: string): unknown
  removeLayer?(id: string): unknown
  moveLayer?(id: string, before?: string): unknown
  getLayer?(id: string): unknown
  triggerRepaint?(): void
  once?(type: "styledata", listener: () => void): unknown
}

/** Minimal GeoJSON, so the package needs no @types/geojson. */
export type Geometry =
  | { readonly type: "Point"; readonly coordinates: readonly [number, number] }
  | { readonly type: "LineString"; readonly coordinates: ReadonlyArray<readonly [number, number]> }
  | { readonly type: "Polygon"; readonly coordinates: ReadonlyArray<ReadonlyArray<readonly [number, number]>> }

export interface FeatureCollection {
  readonly type: "FeatureCollection"
  readonly features: ReadonlyArray<
    {
      readonly type: "Feature"
      /** Set for targets without `promoteId` (native): the source's id field, copied. */
      readonly id?: string | number
      readonly geometry: Geometry
      readonly properties: Record<string, unknown>
    }
  >
}

export interface Feature<P> {
  readonly geometry: Geometry
  readonly properties: P
}

export interface Live {
  readonly compiled: Compiled
  /** Validates against the key's Schema; repaint-only when the report says so. */
  setState<A>(key: StateKey<string, A>, value: A): void
  setStatus<Src extends AnySource>(source: Src, id: string | number, status: StatusValue<string>): void
  /**
   * The typed fast path: no runtime check, because the parameter type is the
   * proof. Rows built by your own TypeScript against the source's Schema type
   * can't have the wrong shape; data from outside (`unknown`) can't be passed
   * here without a cast, so it goes through `load`. Runs the source's
   * derivations once per feature, then hands the data to MapLibre.
   */
  setDataUnchecked<Src extends AnySource>(source: Src, features: ReadonlyArray<Feature<PropertiesOf<Src>>>): void
  /** Same as `setDataUnchecked`; kept under its original name. */
  setData<Src extends AnySource>(source: Src, features: ReadonlyArray<Feature<PropertiesOf<Src>>>): void
  /**
   * Swap in a recompiled style (new theme, new layers) with a minimal diff.
   * Usually that is a handful of `setPaintProperty` / `setFilter` calls worked
   * out from the two compiled specs, so the loaded data is never touched. When
   * the change needs more (a new source, a new root `state` block), it falls
   * back to `setStyle` with a diff, carrying the loaded GeoJSON over: MapLibre
   * diffs against its live state, so an empty `data` would otherwise wipe it.
   */
  restyle(next: Compiled): void
  /** Whether a feature under the pointer is actually visible (paint-only hiding keeps it hit-testable). */
  isVisible(layerId: string, properties: Readonly<Record<string, unknown>>): boolean
  /** The gpu target's custom layers, for picking and readouts; `undefined` on other targets. */
  readonly gpu: GpuLive | undefined
}

/** The calls only the gpu target makes (custom layers). A map without WebGL (a Recorder, a native SDK) leaves them out. */
export type GpuMethods = "addLayer" | "removeLayer" | "moveLayer" | "getLayer" | "triggerRepaint" | "once"

export interface GpuLive {
  /** In draw order, bottom first. */
  layers(): ReadonlyArray<Host.LayerView>
  readonly stats: Host.Stats
}

const hostMap = (map: MapLike): Host.HostMap => {
  const need = ["addLayer", "removeLayer", "moveLayer", "getLayer", "triggerRepaint", "once"] as const
  const m = map as unknown as Record<string, unknown>
  const missing = need.filter((k) => typeof m[k] !== "function")
  if (missing.length) throw new Error(`the gpu target needs map.${missing.join(", map.")}, which this map doesn't have`)
  return map as unknown as Host.HostMap
}

/**
 * Style-diff commands a map can take one by one. Everything here leaves the
 * sources alone, so applying them never makes MapLibre clone or compare the
 * loaded GeoJSON, which is what `setStyle(…, {diff: true})` does: 61–71 ms of
 * main thread per theme switch at 50k stops, 251 ms at 200k (docs/ideas.md).
 */
const directCommands = new Set([
  "setPaintProperty",
  "setLayoutProperty",
  "setFilter",
  "setLayerZoomRange",
  "addLayer",
  "removeLayer",
  "setGlyphs",
  "setSprite",
  "setTransition"
])

/**
 * The commands that turn `prev` into `next`, if this map can apply every one
 * of them directly; otherwise `undefined`, and the caller falls back to
 * `setStyle`. Both specs come from the compiler and hold no data, so the diff
 * is between two small objects.
 */
export const propertyDiff = (
  map: MapLike,
  prev: StyleSpecification,
  next: StyleSpecification
): ReadonlyArray<{ readonly command: string; readonly args: ReadonlyArray<unknown> }> | undefined => {
  const commands = diff(prev, next)
  const m = map as unknown as Record<string, unknown>
  return commands.every((c) => directCommands.has(c.command) && typeof m[c.command] === "function")
    ? commands
    : undefined
}

export const attach = (map: MapLike, initial: Compiled): Live => {
  let compiled = initial
  const state: Record<string, unknown> = {
    ...Object.fromEntries([...initial.states].map(([k, v]) => [k, v.initial])),
    ...initial.lowered.stateValues
  }
  const status = new Map<string, Record<string, string>>() // `${source}/${id}` → { statusName: tag }
  // status overlays: group layer → combination → ids drawn by that overlay
  const members = new Map<string, Map<string, Set<string | number>>>()
  const idsOf = (group: OverlayGroup, combo: string | undefined) =>
    combo === undefined ? [] : [...(members.get(group.layer)?.get(combo) ?? [])]

  const command = <K extends "setPaintProperty" | "setLayoutProperty" | "setFilter">(name: K) => {
    const f = map[name]
    if (!f) throw new Error(`${compiled.target.name} needs map.${name}, which this map doesn't have`)
    return f.bind(map) as NonNullable<MapLike[K]>
  }
  /** Re-emit one lowered property and send it: the only map call a lowered change makes. */
  const apply = (b: Binding) => {
    const value = emitBinding(compiled, b, state, idsOf)
    if (b.section === "filter") command("setFilter")(b.layer, value ?? null)
    else if (b.section === "paint") command("setPaintProperty")(b.layer, b.property, value)
    else command("setLayoutProperty")(b.layer, b.property, value)
  }

  // The gpu target's custom layers, created with the first compiled style that has any.
  let host: Host.Host | undefined
  const data = new Map<string, ReadonlyArray<Feature<unknown>>>() // last rows per source, for a host created by a later restyle
  const gpuHost = (c: Compiled) => {
    if (host || !c.gpu?.layers.length) return
    host = Host.make(hostMap(map), c.gpu.layers, c.palette, state)
    for (const [source, rows] of data) host.setData(source, rows)
  }
  gpuHost(initial)
  /** On the gpu target MapLibre only knows the sources its own layers draw. */
  const inSpec = (source: string) => !compiled.gpu || source in compiled.spec.sources

  const setDataUnchecked = (source: Source<string, any>, features: ReadonlyArray<Feature<unknown>>) => {
    data.set(source.id, features)
    host?.setData(source.id, features)
    if (!inSpec(source.id)) return
    const derivations = compiled.sources.get(source.id)?.derivations ?? []
    // fields only gpu layers read never reach MapLibre's worker
    const only = compiled.gpu?.maplibreFields
      ? new Set([source.idField, ...(compiled.gpu.maplibreFields[source.id] ?? [])])
      : undefined
    const promote = !compiled.target.supports.promoteId
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: features.map((f) => {
        const all = f.properties as Record<string, unknown>
        const properties: Record<string, unknown> = only ? {} : { ...all }
        if (only) for (const k of only) if (k in all) properties[k] = all[k]
        for (const d of derivations) properties[d.property] = d.fn(f.properties)
        const id = promote ? properties[source.idField] : undefined
        return typeof id === "string" || typeof id === "number"
          ? { type: "Feature", id, geometry: f.geometry, properties }
          : { type: "Feature", geometry: f.geometry, properties }
      })
    }
    const target = map.getSource(source.id) as { setData(data: FeatureCollection): void } | undefined
    if (!target) throw new Error(`source "${source.id}" is not in the map's style`)
    target.setData(fc)
  }

  return {
    get compiled() {
      return compiled
    },
    setDataUnchecked,
    setData: setDataUnchecked,
    setState(key, value) {
      Schema.decodeUnknownSync(key.schema as Schema.Codec<unknown, unknown>)(value)
      state[key.name] = value
      host?.setState(key.name, value)
      if (compiled.gpu && !compiled.spec.state?.[key.name]) return // read by gpu layers only
      if (compiled.target.supports["global-state"]) map.setGlobalStateProperty(key.name, value)
      else for (const b of compiled.lowered.state.get(key.name) ?? []) apply(b)
    },
    setStatus(source, id, value) {
      const name = nameOf(value)
      const k = `${source.id}/${id}`
      const before = status.get(k)
      const after = { ...before, [name]: value._tag }
      status.set(k, after)
      host?.setStatus(source.id, id, name, value._tag)
      if (compiled.gpu && !inSpec(source.id)) return
      if (compiled.target.supports["feature-state"]) {
        // a vectorized style draws the source from a tileset, as one of its layers
        const tiled = compiled.spec.layers.find((l) => "source-layer" in l && l["source-layer"] === source.id)
        const feature = tiled && "source" in tiled
          ? { source: tiled.source as string, sourceLayer: source.id, id }
          : { source: source.id, id }
        map.setFeatureState(feature, { [name]: value._tag })
        return
      }
      for (const group of compiled.lowered.status) {
        if (group.source !== source.id || !group.statuses.some((s) => s.name === name)) continue
        const from = comboKey(group.statuses, before)
        const to = comboKey(group.statuses, after)
        if (from === to) continue
        const sets = members.get(group.layer) ?? new Map<string, Set<string | number>>()
        members.set(group.layer, sets)
        if (from !== undefined) sets.get(from)?.delete(id)
        if (to !== undefined) sets.set(to, (sets.get(to) ?? new Set()).add(id))
        // the base layer excludes every non-initial id, so it changes when the feature leaves or joins it
        if (from === undefined || to === undefined) apply(group.filters.get(group.layer)!)
        for (const combo of [from, to]) if (combo !== undefined) apply(group.filters.get(group.overlays.get(combo)!)!)
      }
    },
    restyle(next) {
      const prev = compiled
      compiled = next
      // Preferred: send only the changed properties, computed from the two compiled specs.
      const commands = propertyDiff(map, prev.spec, next.spec)
      if (commands) {
        const m = map as unknown as Record<string, (...args: ReadonlyArray<unknown>) => unknown>
        for (const c of commands) m[c.command]!(...c.args)
      } else {
        // A change the map can't take property by property (a new source, a new
        // root `state` block, …): let MapLibre diff, keeping the loaded data.
        const ours = new Set(next.sources.keys())
        map.setStyle(next.spec, {
          diff: true,
          transformStyle: (previous, spec) => {
            if (!previous) return spec
            const kept = Object.entries(previous.sources).filter(([id]) => ours.has(id) && id in spec.sources)
            return { ...spec, sources: { ...spec.sources, ...Object.fromEntries(kept) } }
          }
        })
      }
      // A lowered spec carries the state it was compiled with: bring it up to date.
      if (!next.target.supports["global-state"]) {
        for (const [key, bindings] of next.lowered.state) {
          if (!Object.is(next.lowered.stateValues[key], state[key])) for (const b of bindings) apply(b)
        }
      }
      for (const group of next.lowered.status) if (members.get(group.layer)?.size) for (const b of group.filters.values()) apply(b)
      // gpu layers: uniforms, and a program or upload only when the shaders or attributes changed
      if (host) host.restyle(next.gpu?.layers ?? [], next.palette)
      else gpuHost(next)
    },
    get gpu() {
      return host && { layers: () => host!.layers(), stats: host.stats }
    },
    isVisible(layerId, properties) {
      const cond = compiled.visibility.get(layerId)
      if (!cond) return true
      const layer = compiled.spec.layers.find((l) => l.id === layerId)
      const src = layer && "source-layer" in layer && layer["source-layer"]
        ? layer["source-layer"]
        : layer && "source" in layer
        ? (layer.source as string)
        : compiled.gpu?.layers.find((l) => l.id === layerId)?.source
      const idField = src ? compiled.sources.get(src)?.source.idField : undefined
      const id = idField ? properties[idField] : undefined
      return Boolean(
        Evaluate.node(cond, {
          zoom: map.getZoom(),
          properties,
          state,
          status: status.get(`${src}/${String(id)}`) ?? {}
        })
      )
    }
  }
}

export interface LoadReport extends Validation.Report {
  /** Check plus derivations plus MapLibre's `setData` call (which hands off to its worker), in ms. */
  readonly totalMs: number
}

/**
 * The checked path, for data that arrives as `unknown` (a fetch, a socket, a
 * worker message): an array of features or a `Source.envelope`. Reads the
 * `Validation` level from the Effect context (default `Full`), checks at that
 * level, and loads the data only if it passes. A failure is a typed
 * `DataError` with the source, the first failing index and the Schema's
 * message; the map keeps its previous data.
 *
 *   yield* Runtime.load(live, vehicles, await res.json())
 */
export const load = <Src extends AnySource>(
  live: Live,
  source: Src,
  input: unknown
): Effect.Effect<LoadReport, Validation.DataError> =>
  Effect.gen(function*() {
    const level = yield* Validation.Validation
    const t0 = performance.now()
    const result = Validation.check(source, input, level)
    if (result._tag === "Err") return yield* Effect.fail(result.error)
    live.setDataUnchecked(source, result.value.features)
    return { ...result.value.report, totalMs: performance.now() - t0 }
  })
