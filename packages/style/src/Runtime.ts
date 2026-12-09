/**
 * Binds a compiled style to a live map. The map is described structurally, so
 * this package doesn't depend on maplibre-gl.
 */
import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec"
import * as Schema from "effect/Schema"
import type { Compiled } from "./Compile.ts"
import * as Evaluate from "./Evaluate.ts"
import type { AnySource, PropertiesOf, Source } from "./Source.ts"
import type { StateKey } from "./State.ts"
import { nameOf, type Value as StatusValue } from "./Status.ts"

export interface MapLike {
  setGlobalStateProperty(name: string, value: unknown): unknown
  setFeatureState(feature: { source: string; id: string | number }, state: Record<string, unknown>): unknown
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
  /** Runs the source's derivations once per feature, then hands the data to MapLibre. */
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

  return {
    get compiled() {
      return compiled
    },
    setState(key, value) {
      Schema.decodeUnknownSync(key.schema as Schema.Codec<unknown, unknown>)(value)
      state[key.name] = value
      map.setGlobalStateProperty(key.name, value)
    },
    setStatus(source, id, value) {
      const name = nameOf(value)
      const k = `${source.id}/${id}`
      status.set(k, { ...status.get(k), [name]: value._tag })
      map.setFeatureState({ source: source.id, id }, { [name]: value._tag })
    },
    setData(source: Source<string, any>, features) {
      const derivations = compiled.sources.get(source.id)?.derivations ?? []
      const fc: FeatureCollection = {
        type: "FeatureCollection",
        features: features.map((f) => {
          const properties: Record<string, unknown> = { ...f.properties }
          for (const d of derivations) properties[d.property] = d.fn(f.properties)
          return { type: "Feature", geometry: f.geometry, properties }
        })
      }
      const target = map.getSource(source.id) as { setData(data: FeatureCollection): void } | undefined
      if (!target) throw new Error(`source "${source.id}" is not in the map's style`)
      target.setData(fc)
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
      const src = layer && "source" in layer ? (layer.source as string) : undefined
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
