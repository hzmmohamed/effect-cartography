/**
 * The `gpu` target: data layers drawn by stagemap's own shaders, inside
 * MapLibre as custom layers, so MapLibre keeps the basemap, labels, camera
 * and gestures.
 *
 * ```ts
 * const compiled = Compile.compileSync(style, palette, { target: Target.gpu() })
 * compiled.report.gpu   // which layer went where, and each subtree's binding rate
 * const live = Runtime.attach(map, compiled)   // the same setState / setStatus / setData / restyle
 * ```
 *
 * Each `Expr`'s dependency tier is a binding rate (`gpu/Ir.ts` has the table):
 * feature fields become vertex attributes, evaluated once per feature on the
 * CPU and uploaded once; static values become constants; theme tokens and
 * static colour maths become uniforms; app state becomes uniforms; zoom is a
 * uniform; hover and selection status are one texel per feature. So a route
 * filter, a theme switch and a hover are a uniform or a texel and the next
 * frame, whatever the number of features.
 *
 * **Unsupported means MapLibre, decided at compile time.** A layer the shader
 * compiler can't draw (a symbol, a fill, a `concat` that reads state, a
 * miter join) stays an ordinary MapLibre layer at the same position, and
 * `report.gpu` says why; `Target.gpu({ strict: true })` turns that into a
 * `CompileError` for circle and line layers. The fallback is the default
 * because the gpu target is an optimisation of a style that is already
 * valid MapLibre: refusing it would make one exotic expression cost the whole
 * map, while keeping it costs exactly what the web target costs, visibly.
 *
 * Picking: MapLibre's `queryRenderedFeatures` can't see custom layers;
 * `@stagemap/pick`'s `Gpu.layer` is a `PickService` over `Live.gpu`.
 */
import type { AnyLayer } from "./Layer.ts"
import type { Style } from "./Style.ts"
import type { Target } from "./Target.ts"
import * as Glsl from "./gpu/Glsl.ts"
import type { LayerPlan } from "./gpu/Host.ts"
import { lower, Unsupported } from "./gpu/Lower.ts"

export * as Closure from "./gpu/Closure.ts"
export * as Columns from "./gpu/Columns.ts"
export * as Encode from "./gpu/Encode.ts"
export * as Glsl from "./gpu/Glsl.ts"
export * as Host from "./gpu/Host.ts"
export * as Ir from "./gpu/Ir.ts"
export * as Lower from "./gpu/Lower.ts"
export * as Mirror from "./gpu/Mirror.ts"
export * as Renderer from "./gpu/Renderer.ts"
export * as Worker from "./gpu/Worker.ts"
export type { LayerPlan, LayerView, Stats, Upload } from "./gpu/Host.ts"
export type { BindingRow, Rate } from "./gpu/Lower.ts"

/** Where one layer of the style is drawn, and why. */
export interface Decision {
  readonly id: string
  readonly type: string
  readonly renderer: "gpu" | "maplibre"
  /** For a MapLibre layer: what kept it off the gpu path. */
  readonly reason?: string
}

export interface Plan {
  /** In draw order, bottom first. */
  readonly layers: ReadonlyArray<LayerPlan>
  readonly decisions: ReadonlyArray<Decision>
  /**
   * Fields the MapLibre layers read, per source. A source drawn by both kinds
   * (stops: dots on the gpu, labels in MapLibre) hands MapLibre only these, so
   * its worker parses and tiles less.
   */
  readonly maplibreFields?: Readonly<Record<string, ReadonlyArray<string>>>
  /**
   * Per source MapLibre draws: the zoom range `[min, max)` in which at least
   * one of its MapLibre layers is drawn (the union of their `minzoom` /
   * `maxzoom`). Outside it no MapLibre layer reads the data, so the runtime
   * keeps the data on the host and hands it over when the camera enters the
   * range (stops: labels from z14, so a load at z12 never serialises the
   * stops for MapLibre's worker).
   */
  readonly maplibreZoom?: Readonly<Record<string, readonly [min: number, max: number]>>
}

/** `maplibreZoom` for a MapLibre spec: per source, the union of its layers' zoom ranges (MapLibre's defaults: 0 and 24). */
export const zoomRanges = (
  layers: ReadonlyArray<{ readonly source?: unknown; readonly minzoom?: number; readonly maxzoom?: number }>
): Record<string, readonly [number, number]> => {
  const out: Record<string, [number, number]> = {}
  for (const l of layers) {
    if (typeof l.source !== "string") continue
    const lo = l.minzoom ?? 0
    const hi = l.maxzoom ?? 24
    const r = out[l.source]
    out[l.source] = r ? [Math.min(r[0], lo), Math.max(r[1], hi)] : [lo, hi]
  }
  return out
}

/** A layer the gpu compiler refused under `strict`. */
export class Refused extends Error {
  readonly layer: string
  constructor(layer: string, reason: string) {
    super(reason)
    this.layer = layer
  }
}

/**
 * Split a style into gpu layers and the layers MapLibre keeps (`rest`, same
 * order). Each gpu layer is placed before the next MapLibre layer after it.
 */
export const plan = (style: Style<string>, target: Target): { readonly plan: Plan; readonly rest: ReadonlyArray<AnyLayer> } => {
  const options = target.gpu ?? { instanced: "auto" as const, strict: false }
  const decisions: Array<Decision> = []
  const lowered = new Map<number, ReturnType<typeof lower>>()
  style.layers.forEach((layer, i) => {
    if (layer._tag === "RawLayer") {
      decisions.push({ id: layer.id, type: layer.spec.type, renderer: "maplibre", reason: "imported style JSON" })
      return
    }
    try {
      lowered.set(i, lower(layer))
      decisions.push({ id: layer.id, type: layer.type, renderer: "gpu" })
    } catch (e) {
      if (!(e instanceof Unsupported)) throw e
      if (options.strict && (layer.type === "circle" || layer.type === "line")) throw new Refused(layer.id, e.message)
      decisions.push({ id: layer.id, type: layer.type, renderer: "maplibre", reason: e.message })
    }
  })
  const rest = style.layers.filter((_, i) => !lowered.has(i))
  const layers = [...lowered].map(([i, l]): LayerPlan => ({
    ...l,
    beforeId: style.layers.slice(i + 1).find((_, j) => !lowered.has(i + 1 + j))?.id,
    instanced: options.instanced,
    shaders: { instanced: Glsl.shaders(l, true), plain: Glsl.shaders(l, false) }
  }))
  return { plan: { layers, decisions }, rest }
}
