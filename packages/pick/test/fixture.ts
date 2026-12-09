import { Expr, Layer, Source, Split, State, Style } from "@stagemap/style"
import { Tiler, TileService } from "@stagemap/tiles"
import * as Schema from "effect/Schema"
import * as Lookup from "../src/Lookup.ts"
import * as PickTile from "../src/PickTile.ts"
import * as Spec from "../src/Spec.ts"

export const Z = 14
/** The tile the fixture's features sit in. */
export const T = { x: 9773, y: 6807 }

/** The lng/lat of a pixel position (0–512) inside tile T at zoom z (default Z). */
export const at = (px: number, py: number, z = Z, t = T) => {
  const n = 2 ** z
  const x = (t.x + px / 512) / n
  const y = (t.y + py / 512) / n
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI
  return { lng: x * 360 - 180, lat }
}

export const stops = Source.geojson("stops", {
  schema: Schema.Struct({ id: Schema.String, route: Schema.String }),
  geometry: "Point",
  idField: "id"
})
export const lines = Source.geojson("lines", {
  schema: Schema.Struct({ id: Schema.String, route: Schema.String }),
  geometry: "LineString",
  idField: "id"
})
export const route = State.key("route", Schema.NullOr(Schema.String), null)
const onRoute = (r: Expr.Expr<string, any>) => Expr.any(Expr.isNull(Expr.state(route)), Expr.eq(r, Expr.state(route)))

/** Circle radius 6 px at z14 (+ 1 px stroke); line 8 px wide; both hidden by the route filter. */
export const style = Style.make(
  Layer.line("lines", lines, (l) => ({ width: 8, visibleWhen: onRoute(l.route) })),
  Layer.circle("dots", stops, (s) => ({
    radius: Expr.interpolate(Expr.zoom, [[10, 2], [14, 6], [18, 10]]),
    strokeWidth: 1,
    visibleWhen: onRoute(s.route)
  }))
)

const point = (id: string, routeId: string, px: number, py: number) => {
  const p = at(px, py)
  return { geometry: { type: "Point", coordinates: [p.lng, p.lat] }, properties: { id, route: routeId } }
}
const line = (id: string, routeId: string, pts: ReadonlyArray<readonly [number, number]>) => ({
  geometry: { type: "LineString", coordinates: pts.map(([x, y]) => {
    const p = at(x, y)
    return [p.lng, p.lat]
  }) },
  properties: { id, route: routeId }
})

/**
 * - `A` (route R1) at (100, 100), `B` (route R2) at (104, 100) on top of it;
 * - `L` (route R1), a horizontal line at y = 300 from x = 50 to 450;
 * - `C` (route R2) at (250, 300), on the line.
 */
export const data = {
  stops: [point("A", "R1", 100, 100), point("B", "R2", 104, 100), point("C", "R2", 250, 300)],
  lines: [line("L", "R1", [[50, 300], [450, 300]])]
}

const plans = {
  derived: Split.split(style, { placement: "client" }).plan,
  prestyled: Split.split(style, { placement: "server" }).plan
}
export const catalog: TileService.Catalog = TileService.cached(() => Tiler.make({ data, plans }))
export const tilesets = { stops: ["stops"], lines: ["lines"] }
export const spec = Spec.make(style)

export const engine = (overrides: Partial<Lookup.Options> = {}) =>
  Lookup.make({
    spec,
    dataset: "fixture",
    tier: "derived",
    load: PickTile.loader(spec, { tilesets }, TileService.local(catalog)),
    ...overrides
  })

export const query = (px: number, py: number, zoom = Z) => ({ point: at(px, py, Math.floor(zoom)), zoom })
