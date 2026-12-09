/**
 * A `MapLike` that renders nothing: it logs every call and keeps the style,
 * global state, feature state and source data those calls would produce.
 *
 * It answers "what does this `setState` cost on that target?" without a map:
 *
 * ```ts
 * const rec = Recorder.make(compiled.spec)
 * const live = Runtime.attach(rec, compiled)
 * live.setState(selectedRoute, "R2")
 * rec.take() // web: [setGlobalStateProperty]; native: [setPaintProperty × N] with literals
 * ```
 *
 * Tests evaluate `rec.style` with MapLibre's own expression engine to check
 * that a lowered target shows the same thing as the web one.
 */
import type { LayerSpecification, StyleSpecification } from "@maplibre/maplibre-gl-style-spec"
import type { FeatureCollection, GpuMethods, MapLike } from "./Runtime.ts"

export type Op =
  | { readonly op: "setGlobalStateProperty"; readonly name: string; readonly value: unknown }
  | {
    readonly op: "setFeatureState"
    readonly source: string
    readonly id: string | number
    readonly state: Readonly<Record<string, unknown>>
  }
  | { readonly op: "setPaintProperty"; readonly layer: string; readonly name: string; readonly value: unknown }
  | { readonly op: "setLayoutProperty"; readonly layer: string; readonly name: string; readonly value: unknown }
  | { readonly op: "setFilter"; readonly layer: string; readonly filter: unknown }
  | { readonly op: "setData"; readonly source: string; readonly features: number }
  | { readonly op: "setStyle"; readonly layers: number }

/** Every map call except the gpu target's custom-layer plumbing (the Recorder has no WebGL). */
export interface Recorder extends Required<Omit<MapLike, GpuMethods>> {
  /** Every call since `make` (or the last `take`). */
  readonly ops: ReadonlyArray<Op>
  /** Returns the ops recorded so far and clears the log. */
  take(): ReadonlyArray<Op>
  /** The style as the calls left it. */
  readonly style: StyleSpecification
  readonly globalState: Readonly<Record<string, unknown>>
  /** `${source}/${id}` → merged feature state. */
  readonly featureState: ReadonlyMap<string, Readonly<Record<string, unknown>>>
  readonly data: ReadonlyMap<string, FeatureCollection>
  zoom: number
}

/** One line per op, for logs and the demo: `setPaintProperty(stop-dots, circle-opacity) ← 1`. */
export const format = (op: Op): string => {
  const v = (x: unknown) => JSON.stringify(x) ?? "undefined"
  switch (op.op) {
    case "setGlobalStateProperty":
      return `setGlobalStateProperty(${op.name}) ← ${v(op.value)}`
    case "setFeatureState":
      return `setFeatureState(${op.source}/${op.id}) ← ${v(op.state)}`
    case "setPaintProperty":
    case "setLayoutProperty":
      return `${op.op}(${op.layer}, ${op.name}) ← ${v(op.value)}`
    case "setFilter":
      return `setFilter(${op.layer}) ← ${v(op.filter)}`
    case "setData":
      return `setData(${op.source}) ← ${op.features} features`
    case "setStyle":
      return `setStyle(${op.layers} layers)`
  }
}

export const make = (spec: StyleSpecification, zoom = 12): Recorder => {
  let style: StyleSpecification = structuredClone(spec)
  let ops: Array<Op> = []
  const globalState: Record<string, unknown> = Object.fromEntries(
    Object.entries(spec.state ?? {}).map(([k, v]) => [k, (v as { default: unknown }).default])
  )
  const featureState = new Map<string, Record<string, unknown>>()
  const data = new Map<string, FeatureCollection>()

  const layer = (id: string): Record<string, unknown> => {
    const l = style.layers.find((x) => x.id === id)
    if (!l) throw new Error(`no layer "${id}"`)
    return l as unknown as Record<string, unknown>
  }
  const setIn = (id: string, section: "paint" | "layout", name: string, value: unknown) => {
    const l = layer(id)
    const s = { ...(l[section] as Record<string, unknown> | undefined) }
    if (value === undefined || value === null) delete s[name]
    else s[name] = value
    l[section] = s
  }

  const rec: Recorder = {
    get ops() {
      return ops
    },
    take() {
      const out = ops
      ops = []
      return out
    },
    get style() {
      return style
    },
    globalState,
    featureState,
    data,
    zoom,
    getZoom() {
      return rec.zoom
    },
    setGlobalStateProperty(name, value) {
      ops.push({ op: "setGlobalStateProperty", name, value })
      globalState[name] = value
    },
    setFeatureState(feature, state) {
      ops.push({ op: "setFeatureState", source: feature.source, id: feature.id, state })
      const k = `${feature.source}/${feature.id}`
      featureState.set(k, { ...featureState.get(k), ...state })
    },
    setPaintProperty(id, name, value) {
      ops.push({ op: "setPaintProperty", layer: id, name, value })
      setIn(id, "paint", name, value)
    },
    setLayoutProperty(id, name, value) {
      ops.push({ op: "setLayoutProperty", layer: id, name, value })
      setIn(id, "layout", name, value)
    },
    setFilter(id, filter) {
      ops.push({ op: "setFilter", layer: id, filter })
      const l = layer(id)
      if (filter === undefined || filter === null) delete l.filter
      else l.filter = filter
    },
    getSource(id) {
      if (!(id in style.sources)) return undefined
      return {
        setData(fc: FeatureCollection) {
          ops.push({ op: "setData", source: id, features: fc.features.length })
          data.set(id, fc)
        }
      }
    },
    setStyle(next, options) {
      const previous = style
      style = structuredClone(options?.transformStyle ? options.transformStyle(previous, next) : next)
      ops.push({ op: "setStyle", layers: style.layers.length })
    }
  }
  return rec
}

/** The layer as the recorded calls left it. */
export const layer = (rec: Recorder, id: string): LayerSpecification | undefined =>
  rec.style.layers.find((l) => l.id === id)
