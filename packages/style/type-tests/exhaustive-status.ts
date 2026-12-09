// A new status was added ("Disrupted"). Every style that matches on it now fails to compile.
import { Expr, Layer } from "../src/index.ts"
import { stops, StopStatus } from "./setup.ts"

export const dots = Layer.circle("stop-dots", stops, () => ({
  color: Expr.match(
    Expr.status(stops, StopStatus),
    // @ts-expect-error Property 'Disrupted' is missing
    { Idle: "#888888", Hovered: "#ff6600", Selected: "#cc3300" }
  )
}))
