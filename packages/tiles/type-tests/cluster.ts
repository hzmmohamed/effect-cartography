// Cluster aggregates read numeric fields only, and the cluster source is typed by them.
import { Expr, Layer, Source } from "@stagemap/style"
import * as Schema from "effect/Schema"
import { Cluster } from "../src/index.ts"

const stops = Source.geojson("stops", {
  schema: Schema.Struct({ id: Schema.String, name: Schema.String, riders: Schema.Number }),
  geometry: "Point",
  idField: "id"
})

const clusters = Cluster.make(stops, "stop-clusters", { aggregates: { riders: "sum" } })
export const dots = Layer.circle("clusters", clusters.source, (c) => ({
  radius: Expr.add(Expr.sqrt(c.count), Expr.div(c.riders, 1000))
}))

// @ts-expect-error: `name` is a string; it can't be summed
export const byName = Cluster.make(stops, "x", { aggregates: { name: "sum" } })

// @ts-expect-error: no field `capacity` on stops
export const missing = Cluster.make(stops, "y", { aggregates: { capacity: "max" } })

export const unknownField = Layer.circle("c", clusters.source, (c) => ({
  // @ts-expect-error: only `riders` was aggregated
  radius: c.capacity
}))
