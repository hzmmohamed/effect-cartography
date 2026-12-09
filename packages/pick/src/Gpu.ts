/**
 * Picking for the gpu target. Its layers are MapLibre custom layers, which
 * `queryRenderedFeatures` can't see, so this answers from the columns the
 * layers drew from: a `flatbush` index over each layer's primitives (built
 * once per upload, lazily), then an exact test per candidate. The test runs
 * the layer's own shader logic in JavaScript (`Gpu.Mirror`, through
 * `Live.gpu`): a stop's radius at this zoom and status, and whether
 * `visibleWhen` shows it with the current state. A hidden stop is never
 * picked; the one beneath it is.
 *
 * Synchronous and on the main thread, like `Maplibre.layer`: a pick is an
 * index lookup plus a few candidates.
 */
import type { Gpu as StyleGpu, Runtime } from "@stagemap/style"
import * as Effect from "effect/Effect"
import Flatbush from "flatbush"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { PickService, type Picked, type Query } from "./PickService.ts"

const mercator = (lng: number, lat: number): readonly [number, number] => [
  (lng + 180) / 360,
  (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / 360
]

export interface Options {
  /** Layer ids to pick from (default: every gpu layer). */
  readonly layers?: ReadonlyArray<string>
  /** How far from the pointer a candidate may start, in CSS pixels: the largest radius or half width you draw. Default 48. */
  readonly radius?: number
}

const indexes = new WeakMap<StyleGpu.Columns.Columns, Flatbush>()

const indexOf = (view: StyleGpu.LayerView): Flatbush | undefined => {
  const cols = view.columns
  if (!cols || cols.count === 0) return undefined
  let index = indexes.get(cols)
  if (!index) {
    index = new Flatbush(cols.count)
    const p = cols.points
    if (view.kind === "circle") for (let i = 0; i < cols.count; i++) index.add(p[i * 2]!, p[i * 2 + 1]!, p[i * 2]!, p[i * 2 + 1]!)
    else {
      for (let i = 0; i < cols.count; i++) {
        const [x0, y0, x1, y1] = [p[i * 4]!, p[i * 4 + 1]!, p[i * 4 + 2]!, p[i * 4 + 3]!]
        index.add(Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1))
      }
    }
    index.finish()
    indexes.set(cols, index)
  }
  return index
}

/** Squared distance from (px, py) to the segment (ax, ay)–(bx, by). */
const segment2 = (px: number, py: number, ax: number, ay: number, bx: number, by: number) => {
  const dx = bx - ax
  const dy = by - ay
  const len2 = dx * dx + dy * dy
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0
  const ex = px - (ax + dx * t)
  const ey = py - (ay + dy * t)
  return ex * ex + ey * ey
}

/** The topmost visible feature of a gpu layer under the point. */
export const pickSync = (live: Runtime.Live, query: Query, options: Options = {}): Picked | undefined => {
  const views = live.gpu?.layers() ?? []
  const only = query.layers ?? options.layers
  const world = 512 * 2 ** query.zoom // CSS pixels per mercator unit
  const [x, y] = mercator(query.point.lng, query.point.lat)
  const r = (options.radius ?? 48) / world
  for (let l = views.length - 1; l >= 0; l--) {
    const view = views[l]!
    if (only && !only.includes(view.id)) continue
    const index = indexOf(view)
    if (!index) continue
    const cols = view.columns!
    // later primitives are drawn on top
    const hits = index.search(x - r, y - r, x + r, y + r).sort((a, b) => b - a)
    for (const i of hits) {
      const extent = view.extent(i, query.zoom)
      if (extent === undefined) continue
      const p = cols.points
      const d2 = view.kind === "circle"
        ? (p[i * 2]! - x) ** 2 + (p[i * 2 + 1]! - y) ** 2
        : segment2(x, y, p[i * 4]!, p[i * 4 + 1]!, p[i * 4 + 2]!, p[i * 4 + 3]!)
      if (Math.sqrt(d2) * world > extent) continue
      const f = cols.featureOf[i]!
      return {
        layer: view.id,
        source: view.source,
        id: cols.ids[f]!,
        properties: cols.rows[f]!.properties as Readonly<Record<string, unknown>>
      }
    }
  }
  return undefined
}

export const layer = (live: Runtime.Live, options: Options = {}): Layer.Layer<PickService> =>
  Layer.succeed(PickService)({
    egress: "nothing",
    pick: (query: Query) => Effect.sync(() => Option.fromUndefinedOr(pickSync(live, query, options))),
    // the layers read state from the same uniforms the runtime sets
    setState: () => {},
    viewport: () => {}
  })
