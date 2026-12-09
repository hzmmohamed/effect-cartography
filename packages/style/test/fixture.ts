import * as Schema from "effect/Schema"
import { Expr, Layer, Source, State, Status, Style, type Theme } from "../src/index.ts"

export const Stop = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  route: Schema.String,
  riders: Schema.Number,
  capacity: Schema.Number,
  mode: Schema.Literals(["bus", "metro", "microbus"])
})

export const stops = Source.geojson("stops", { schema: Stop, geometry: "Point", idField: "id" })
export const StopStatus = Status.define("status", ["Idle", "Hovered", "Selected"])
export const selectedRoute = State.key("selectedRoute", Schema.NullOr(Schema.String), null)
export const load = Source.derive(stops, "load", (s) => s.riders / s.capacity)

export const light: Theme.Palette = {
  paper: "#f6f4ef",
  land: "#ece8df",
  water: "#a9c7e0",
  ink: "#1d2430",
  muted: "#9aa3ad",
  accent: "#d9480f",
  warning: "#c92a2a",
  halo: "#ffffff"
}

export const style = Style.make(
  Layer.background("paper", { color: Expr.theme("paper") }),
  Layer.circle("stop-dots", stops, (stop) => ({
    radius: Expr.mul(Expr.interpolate(Expr.zoom, [[10, 2], [16, 8]]), Expr.add(0.5, Expr.clamp(load, 0, 1))),
    color: Expr.match(Expr.status(stops, StopStatus), {
      Idle: Expr.match(stop.mode, { bus: Expr.theme("ink"), metro: Expr.theme("accent"), microbus: Expr.theme("muted") }),
      Hovered: Expr.theme("accent"),
      Selected: Expr.darken(Expr.theme("accent"), 0.3)
    }),
    visibleWhen: Expr.any(Expr.isNull(Expr.state(selectedRoute)), Expr.eq(stop.route, Expr.state(selectedRoute)))
  }))
)
