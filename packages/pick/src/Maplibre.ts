/**
 * The baseline: MapLibre's `queryRenderedFeatures` at the pointer, on the main
 * thread, then the first feature `Runtime.isVisible` accepts (a paint-only
 * `visibleWhen` leaves hidden features in the tiles, and MapLibre returns
 * them). Synchronous: the whole cost lands in the pointer handler, and it
 * grows with the number of features near the point.
 */
import type { Runtime } from "@stagemap/style"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { PickService, type Picked, type Query } from "./PickService.ts"

/** The part of `maplibregl.Map` this uses. */
export interface MapLike {
  project(lngLat: readonly [number, number]): { x: number; y: number }
  queryRenderedFeatures(
    point: readonly [number, number],
    options?: { layers?: Array<string> }
  ): Array<{
    readonly id?: string | number | undefined
    readonly layer: { readonly id: string }
    readonly source: string
    readonly sourceLayer?: string | undefined
    readonly properties: Record<string, unknown>
  }>
}

/** Pick with `queryRenderedFeatures` from `layers` (default: those of the query). */
export const pickSync = (map: MapLike, live: Runtime.Live, query: Query, layers?: ReadonlyArray<string>): Picked | undefined => {
  const p = query.pixel ?? map.project([query.point.lng, query.point.lat])
  const only = query.layers ?? layers
  for (const f of map.queryRenderedFeatures([p.x, p.y], only ? { layers: [...only] } : {})) {
    if (f.id === undefined || !live.isVisible(f.layer.id, f.properties)) continue
    return { layer: f.layer.id, source: f.sourceLayer ?? f.source, id: f.id, properties: f.properties }
  }
  return undefined
}

export const layer = (map: MapLike, live: Runtime.Live, options: { readonly layers?: ReadonlyArray<string> } = {}): Layer.Layer<PickService> =>
  Layer.succeed(PickService)({
    egress: "nothing",
    pick: (query: Query) => Effect.sync(() => Option.fromUndefinedOr(pickSync(map, live, query, options.layers))),
    // `Runtime.Live.setState` already updated what `isVisible` reads
    setState: () => {},
    viewport: () => {}
  })
