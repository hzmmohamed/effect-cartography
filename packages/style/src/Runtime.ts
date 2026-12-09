/**
 * Binds a compiled style to a live map. The map is described structurally, so
 * this package doesn't depend on maplibre-gl.
 */
import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { Compiled } from "./Compile.ts"
import * as Evaluate from "./Evaluate.ts"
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
}

/** Minimal GeoJSON, so the package needs no @types/geojson. */
export type Geometry =
  | { readonly type: "Point"; readonly coordinates: readonly [number, number] }
  | { readonly type: "LineString"; readonly coordinates: ReadonlyArray<readonly [number, number]> }
  | { readonly type: "Polygon"; readonly coordinates: ReadonlyArray<ReadonlyArray<readonly [number, number]>> }

export interface FeatureCollection {
  readonly type: "FeatureCollection"
  readonly features: ReadonlyArray<
    { readonly type: "Feature"; readonly geometry: Geometry; readonly properties: Record<string, unknown> }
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
   * Keeps the data already loaded into this style's GeoJSON sources: MapLibre
   * diffs against its live state, so an empty `data` in the new spec would
   * otherwise wipe them.
   */
  restyle(next: Compiled): void
  /** Whether a feature under the pointer is actually visible (paint-only hiding keeps it hit-testable). */
  isVisible(layerId: string, properties: Readonly<Record<string, unknown>>): boolean
}

export const attach = (map: MapLike, initial: Compiled): Live => {
  let compiled = initial
  const state: Record<string, unknown> = Object.fromEntries([...initial.states].map(([k, v]) => [k, v.initial]))
  const status = new Map<string, Record<string, string>>() // `${source}/${id}` → { statusName: tag }

  const setDataUnchecked = (source: Source<string, any>, features: ReadonlyArray<Feature<unknown>>) => {
    const derivations = compiled.sources.get(source.id)?.derivations ?? []
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: features.map((f) => {
        const properties: Record<string, unknown> = { ...(f.properties as Record<string, unknown>) }
        for (const d of derivations) properties[d.property] = d.fn(f.properties)
        return { type: "Feature", geometry: f.geometry, properties }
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
      map.setGlobalStateProperty(key.name, value)
    },
    setStatus(source, id, value) {
      const name = nameOf(value)
      const k = `${source.id}/${id}`
      status.set(k, { ...status.get(k), [name]: value._tag })
      // a vectorized style draws the source from a tileset, as one of its layers
      const tiled = compiled.spec.layers.find((l) => "source-layer" in l && l["source-layer"] === source.id)
      const target = tiled && "source" in tiled
        ? { source: tiled.source as string, sourceLayer: source.id, id }
        : { source: source.id, id }
      map.setFeatureState(target, { [name]: value._tag })
    },
    restyle(next) {
      compiled = next
      const ours = new Set(next.sources.keys())
      map.setStyle(next.spec, {
        diff: true,
        transformStyle: (previous, spec) => {
          if (!previous) return spec
          const kept = Object.entries(previous.sources).filter(([id]) => ours.has(id) && id in spec.sources)
          return { ...spec, sources: { ...spec.sources, ...Object.fromEntries(kept) } }
        }
      })
    },
    isVisible(layerId, properties) {
      const cond = compiled.visibility.get(layerId)
      if (!cond) return true
      const layer = compiled.spec.layers.find((l) => l.id === layerId)
      const src = layer && "source-layer" in layer && layer["source-layer"]
        ? layer["source-layer"]
        : layer && "source" in layer ? (layer.source as string) : undefined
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
