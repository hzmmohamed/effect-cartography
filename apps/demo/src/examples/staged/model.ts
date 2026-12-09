// The data contract: one Schema per source, plus the state the style reacts to.
// Shared by the style, the data loader and the click handler.
import { Derivation, Source, State, Status } from "@stagemap/style"
import * as Schema from "effect/Schema"

export const Mode = Schema.Literals(["bus", "metro", "microbus"])

export const routes = Source.geojson("routes", {
  schema: Schema.Struct({ id: Schema.String, name: Schema.String, mode: Mode }),
  geometry: "LineString",
  idField: "id"
})

export const stops = Source.geojson("stops", {
  schema: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    route: Schema.String,
    riders: Schema.Number,
    capacity: Schema.Number,
    mode: Mode
  }),
  geometry: "Point",
  idField: "id"
})

/** Per-stop UI status, kept in MapLibre feature-state. */
export const StopStatus = Status.define("status", ["Idle", "Hovered", "Selected"])

/** App state the style reads. `null` = all routes. */
export const selectedRoute = State.key("selectedRoute", Schema.NullOr(Schema.String), null)

/**
 * Computed once per stop on the host; read on the GPU like any field. Named,
 * so a worker or tile server can run it too (see the Split page).
 */
export const load = Derivation.named(stops, "load", {
  input: Schema.Struct({ riders: Schema.Number, capacity: Schema.Number }),
  output: Schema.Number,
  fn: (s) => s.riders / s.capacity
})
