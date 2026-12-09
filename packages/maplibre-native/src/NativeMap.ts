/**
 * A `Runtime.MapLike` over maplibre-react-native 11 (Fabric), so the same
 * `Runtime.attach(map, compiled)` drives a phone.
 *
 * maplibre-react-native has almost no imperative style API: `MapRef` has
 * camera and query methods, and the only style-changing commands are
 * `GeoJSONSourceRef.setFeatureState` / `VectorSourceRef.setFeatureState`.
 * Paint, layout, filter and data changes are *props*: a `<Layer id="x">` child
 * of `<Map>` adopts the style layer `x` if it exists (MLRNLayer.kt `addToMap`,
 * MLRNLayer.m `addToMap:`) and applies its `paint`/`layout`/`filter`; a
 * `<GeoJSONSource id="s">` adopts style source `s` the same way
 * (MLRNSource.kt / MLRNSource.m) and sets its `data`.
 *
 * So this adapter turns calls into a `Scene`, the props to render:
 *
 * - `mapStyle`: the compiled spec, replaced only by `setStyle`;
 * - `layers`: full layer specs for every layer a call touched, to render as
 *   `<Layer {...spec} />` (see `Children.tsx`);
 * - `data`: per-source GeoJSON for `<GeoJSONSource id data />`.
 *
 * `setFeatureState` goes straight to the bound source ref. Listeners hear
 * about scene changes once per microtask, so one `setState` that issues five
 * `setPaintProperty` calls becomes one render and one Fabric commit.
 */
import type * as Spec from "@maplibre/maplibre-gl-style-spec"
import type { GeoJSONSourceRef, LayerSpecification, MapRef, StyleSpecification } from "@maplibre/maplibre-react-native"
import type { Runtime } from "@stagemap/style"

/** The native handles the adapter calls into; set once the views are mounted. */
export interface Handles {
  readonly map?: MapRef | null
  /** The `ref` of the `<GeoJSONSource id={id}>` rendered from `scene.data` (or written by hand). */
  readonly source: (id: string) => GeoJSONSourceRef | null | undefined
}

export interface Scene {
  /** For `<Map mapStyle={…}>`. An inline object: v11's `mapStyle` accepts `string | StyleSpecification`. */
  readonly mapStyle: StyleSpecification
  /** Layers whose paint, layout or filter changed since the last `setStyle`, merged into full specs. */
  readonly layers: ReadonlyArray<LayerSpecification>
  /** Source data set at runtime, for `<GeoJSONSource id data>`. */
  readonly data: ReadonlyArray<{ readonly id: string; readonly data: GeoJSON.FeatureCollection }>
  /** Bumped on every change: a cheap dependency for a render. */
  readonly version: number
}

/** No custom layers on native: the gpu target is web-only. */
export interface NativeMap extends Required<Omit<Runtime.MapLike, Runtime.GpuMethods>> {
  readonly scene: Scene
  subscribe(listener: (scene: Scene) => void): () => void
  bind(handles: Handles): void
  /**
   * `MapRef.getZoom()` is async; `Runtime.isVisible` needs the zoom now. Feed
   * this from `<Map onRegionIsChanging / onRegionDidChange>`.
   */
  setViewState(view: { readonly zoom: number }): void
}

type FeatureStateValue = Parameters<GeoJSONSourceRef["setFeatureState"]>[1][string]

/**
 * Our `Runtime.FeatureCollection` uses readonly tuples; GeoJSON's types are
 * mutable. The JSON is the same, so this is a view, not a copy.
 */
const toGeoJSON = (fc: Runtime.FeatureCollection): GeoJSON.FeatureCollection => fc as unknown as GeoJSON.FeatureCollection

/**
 * maplibre-react-native 11.5.1 types its props with style-spec 26.4.4;
 * stagemap compiles against 27.2.0. They differ only in corners stagemap
 * doesn't emit (e.g. `collator` inside `light.anchor`), and the compiled spec
 * passes `validateStyleMin`, so the JSON is crossed over here, in one place.
 */
const toNativeStyle = (spec: Spec.StyleSpecification): StyleSpecification => spec as unknown as StyleSpecification
const toNativeLayer = (spec: Spec.LayerSpecification): LayerSpecification => spec as unknown as LayerSpecification

export const make = (initial: Spec.StyleSpecification, zoom = 0): NativeMap => {
  let mapStyle = initial
  const touched = new Map<string, Spec.LayerSpecification>()
  const data = new Map<string, GeoJSON.FeatureCollection>()
  const listeners = new Set<(scene: Scene) => void>()
  let handles: Handles | undefined
  let version = 0
  let scheduled = false
  let currentZoom = zoom
  const pending: Array<{ source: string; id: string | number; state: Record<string, FeatureStateValue> }> = []

  const snapshot = (): Scene => ({
    mapStyle: toNativeStyle(mapStyle),
    layers: [...touched.values()].map(toNativeLayer),
    data: [...data].map(([id, d]) => ({ id, data: d })),
    version
  })
  const changed = () => {
    version++
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      const scene = snapshot()
      for (const l of listeners) l(scene)
    })
  }
  const edit = (id: string, f: (layer: Record<string, unknown>) => void) => {
    const base = touched.get(id) ?? mapStyle.layers.find((l) => l.id === id)
    if (!base) throw new Error(`no layer "${id}" in the style`)
    const next = { ...base } as Record<string, unknown>
    f(next)
    touched.set(id, next as unknown as Spec.LayerSpecification)
    changed()
  }
  const setIn = (section: "paint" | "layout") => (id: string, name: string, value: unknown) =>
    edit(id, (l) => {
      const s = { ...(l[section] as Record<string, unknown> | undefined) }
      if (value === undefined || value === null) delete s[name]
      else s[name] = value
      l[section] = s
    })
  const sendFeatureState = (p: (typeof pending)[number]) => {
    const ref = handles?.source(p.source)
    if (!ref) return false
    ref.setFeatureState({ id: p.id }, p.state).catch((e: unknown) => {
      console.warn(`setFeatureState(${p.source}/${p.id}) failed`, e)
    })
    return true
  }

  return {
    get scene() {
      return snapshot()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    bind(next) {
      handles = next
      // feature state set before the source view mounted
      for (const p of pending.splice(0)) if (!sendFeatureState(p)) pending.push(p)
    },
    setViewState(view) {
      currentZoom = view.zoom
    },
    getZoom: () => currentZoom,
    setGlobalStateProperty(name) {
      // Target.maplibreNative never emits global-state unless told the binding has a setter.
      throw new Error(`maplibre-react-native 11 has no setGlobalStateProperty ("${name}"): compile for a native Target`)
    },
    setFeatureState(feature, state) {
      const p = { source: feature.source, id: feature.id, state: state as Record<string, FeatureStateValue> }
      if (!sendFeatureState(p)) pending.push(p)
    },
    setPaintProperty: setIn("paint"),
    setLayoutProperty: setIn("layout"),
    setFilter(id, filter) {
      edit(id, (l) => {
        if (filter === undefined || filter === null) delete l.filter
        else l.filter = filter
      })
    },
    getSource(id) {
      if (!(id in mapStyle.sources)) return undefined
      return {
        setData(fc: Runtime.FeatureCollection) {
          data.set(id, toGeoJSON(fc))
          changed()
        }
      }
    },
    setStyle(next, options) {
      mapStyle = options?.transformStyle ? options.transformStyle(mapStyle, next) : next
      touched.clear() // the new spec carries every property; overrides would be stale
      changed()
    }
  }
}
