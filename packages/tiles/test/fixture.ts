import { Compile, Derivation, Expr, Layer, Source, Split, State, Status, Style, type Theme } from "@stagemap/style"
import * as Schema from "effect/Schema"
import { Cluster, Tiler, TileService } from "../src/index.ts"

export const stops = Source.geojson("stops", {
  schema: Schema.Struct({ id: Schema.String, route: Schema.String, riders: Schema.Number, capacity: Schema.Number, mode: Schema.Literals(["bus", "metro"]) }),
  geometry: "Point",
  idField: "id"
})
export const load = Derivation.named(stops, "load", {
  input: Schema.Struct({ riders: Schema.Number, capacity: Schema.Number }),
  output: Schema.Number,
  fn: (s) => s.riders / s.capacity
})
export const clusters = Cluster.make(stops, "stop-clusters", { aggregates: { riders: "sum", capacity: "sum" }, maxZoom: 12 })
export const StopStatus = Status.define("status", ["Idle", "Hovered"])
export const selected = State.key("selected", Schema.NullOr(Schema.String), null)

export const style = Style.make(
  Layer.circle("clusters", clusters.source, (c) => ({
    radius: Expr.add(6, Expr.sqrt(c.count)),
    color: Expr.when(Expr.gt(Expr.div(c.riders, c.capacity), 1), Expr.theme("warning"), Expr.theme("accent"))
  })),
  Layer.circle("dots", stops, (s) => ({
    radius: Expr.mul(Expr.interpolate(Expr.zoom, [[10, 2], [16, 8]]), Expr.add(0.5, Expr.clamp(load, 0, 1.5))),
    color: Expr.match(Expr.status(stops, StopStatus), {
      Idle: Expr.when(Expr.gt(load, 1), Expr.theme("warning"), Expr.match(s.mode, { bus: Expr.theme("ink"), metro: Expr.theme("accent") })),
      Hovered: Expr.theme("accent")
    }),
    visibleWhen: Expr.any(Expr.isNull(Expr.state(selected)), Expr.eq(s.route, Expr.state(selected)))
  }))
)

export const light: Theme.Palette = {
  paper: "#f6f4ef", land: "#ece8df", water: "#a9c7e0", ink: "#1d2430",
  muted: "#9aa3ad", accent: "#d9480f", warning: "#c92a2a", halo: "#ffffff"
}

/** A seeded cloud of stops around Cairo. */
export const data = (n: number) => {
  let seed = 3
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
  return Array.from({ length: n }, (_, i) => ({
    geometry: { type: "Point", coordinates: [31.2357 + (rand() - 0.5) * 0.2, 30.0444 + (rand() - 0.5) * 0.2] },
    properties: { id: `S${i}`, route: `R${i % 5}`, riders: Math.round(rand() * 800), capacity: 600, mode: i % 3 ? "bus" : "metro" }
  }))
}

export const plans = {
  derived: JSON.parse(JSON.stringify(Split.split(style, { placement: "client" }).plan)) as Split.Plan,
  prestyled: JSON.parse(JSON.stringify(Split.split(style, { placement: "server" }).plan)) as Split.Plan
}
export const client = {
  derived: Compile.compileSync(style, light),
  prestyled: Compile.compileSync(Split.split(style, { placement: "server" }).client, light)
}

export const catalog: TileService.Catalog = TileService.cached((dataset) =>
  Tiler.make({ data: { stops: data(Number(dataset)) }, plans, clusters: [clusters.spec] })
)

/** The tile containing a lng/lat at zoom z. */
export const tileAt = (lng: number, lat: number, z: number) => {
  const n = 2 ** z
  const r = (lat * Math.PI) / 180
  return { z, x: Math.floor(((lng + 180) / 360) * n), y: Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n) }
}
