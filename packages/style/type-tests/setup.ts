import * as Schema from "effect/Schema"
import { Source, State, Status } from "../src/index.ts"

export const stops = Source.geojson("stops", {
  schema: Schema.Struct({
    id: Schema.String,
    route: Schema.String,
    riders: Schema.Number,
    mode: Schema.Literals(["bus", "metro", "microbus"])
  }),
  geometry: "Point",
  idField: "id"
})
export const routes = Source.geojson("routes", {
  schema: Schema.Struct({ id: Schema.String, name: Schema.String }),
  geometry: "LineString",
  idField: "id"
})
export const StopStatus = Status.define("status", ["Idle", "Hovered", "Selected", "Disrupted"])
export const selectedRoute = State.key("selectedRoute", Schema.NullOr(Schema.String), null)
