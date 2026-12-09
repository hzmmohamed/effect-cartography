// Colour maths runs in the compiler, so it only takes static colours.
import { Expr, Layer } from "../src/index.ts"
import { stops } from "./setup.ts"

export const dots = Layer.circle("stop-dots", stops, (stop) => ({
  color: Expr.darken(
    // @ts-expect-error a feature-dependent colour can't be darkened at compile time
    Expr.match(stop.mode, { bus: "#224488", metro: "#cc3300", microbus: "#888888" }),
    0.2
  )
}))
