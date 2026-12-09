// A named derivation's input Schema must describe fields the source has, with the same types.
import * as Schema from "effect/Schema"
import { Derivation, Expr } from "../src/index.ts"
import { stops } from "./setup.ts"

export const load = Derivation.named(stops, "load", {
  input: Schema.Struct({ riders: Schema.Number }),
  output: Schema.Number,
  fn: (s) => s.riders / 100
})
export const radius: Expr.Expr<number, "feature:stops"> = Expr.mul(load, 2)

// @ts-expect-error: stops have no `capacity`
export const missing = Derivation.named(stops, "fill", {
  input: Schema.Struct({ capacity: Schema.Number }),
  output: Schema.Number,
  fn: (s) => s.capacity
})

// @ts-expect-error: `riders` is a number, not a string
export const wrongType = Derivation.named(stops, "label", {
  input: Schema.Struct({ riders: Schema.String }),
  output: Schema.String,
  fn: (s) => s.riders
})

export const badFn = Derivation.named(stops, "bad", {
  input: Schema.Struct({ riders: Schema.Number }),
  output: Schema.Number,
  // @ts-expect-error: returns a string where the output Schema says number
  fn: (s) => String(s.riders)
})
