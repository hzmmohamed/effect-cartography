// Generated from /xyz/10000/stops.json, /xyz/10000/routes.json by Xyz.codegen: do not edit.
// Fields come from TileJSON vector_layers; a field described other than Number/String/Boolean is Schema.Unknown.
import { Source } from "@stagemap/style"
import * as Schema from "effect/Schema"

export const stops = Source.geojson("stops", {
  schema: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    route: Schema.String,
    riders: Schema.Number,
    capacity: Schema.Number,
    mode: Schema.String,
  }),
  geometry: "Point",
  idField: "id"
})

export const routes = Source.geojson("routes", {
  schema: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    mode: Schema.String,
  }),
  geometry: "LineString",
  idField: "id"
})
