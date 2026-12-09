/**
 * Question 1, as types: the GPU side follows the Effect Schema. `tsc` checks
 * this file (`pnpm check`); every `@ts-expect-error` is a mistake the compiler
 * catches, and an unused one fails the build.
 */
import { Source } from "@stagemap/style"
import * as Schema from "effect/Schema"
import { type d, tgpu } from "typegpu"
import { load, stops } from "../../apps/demo/src/examples/staged/model.ts"
import * as Bridge from "./Bridge.ts"

const bridge = Bridge.make(stops, { fields: ["route", "mode"], derived: { load } })

// The struct's type is computed from the Schema: strings and literal unions are codes, numbers are floats.
type Row = d.Infer<typeof bridge.Feature>
export const row: Row = { pos: undefined as unknown as d.v2f, route: 3, mode: 1, load: 0.4 }
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
export const fieldTypes: Equal<
  (typeof bridge.Feature)["propTypes"],
  { readonly pos: d.Vec2f; readonly route: d.U32; readonly mode: d.U32; readonly load: d.F32 }
> = true

// A field the Schema doesn't have. Renaming `route` in model.ts lands here.
// @ts-expect-error "routeId" is not a field of stops
Bridge.make(stops, { fields: ["routeId"] })

// A derivation of another source.
const routes = Source.geojson("routes", { schema: Schema.Struct({ id: Schema.String }), geometry: "LineString", idField: "id" })
// @ts-expect-error `load` reads "feature:stops", not "feature:routes"
Bridge.make(routes, { fields: ["id"], derived: { load } })

// Shader code reads the struct through its type: a missing field is a compile error on the GPU side too.
export const gpuCode = tgpu.fn([bridge.Feature], bridge.Feature.propTypes.load)((feature) => {
  "use gpu"
  // @ts-expect-error the struct has no `riders`: it was not bridged
  void feature.riders
  return feature.load * 2
})

// Columns are typed by the struct: a float column where a code column belongs is refused.
declare const columns: ReturnType<typeof bridge.toColumns>
export const routeColumn: Uint32Array = columns.data.route
// @ts-expect-error `load` is an f32 column
export const loadColumn: Uint32Array = columns.data.load
