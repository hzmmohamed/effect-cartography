// Colours, field names and value types are checked; in JSON they fail at runtime (or silently).
import { Expr, Layer } from "../src/index.ts"
import { stops } from "./setup.ts"

export const dots = Layer.circle("stop-dots", stops, (stop) => ({
  // @ts-expect-error "banana" is not a Color
  color: "banana",
  // @ts-expect-error a typo'd field doesn't exist
  radius: stop.ridres
}))

export const labels = Layer.symbol("stop-labels", stops, (stop) => ({
  // @ts-expect-error a number is not a string label
  text: stop.riders
}))
