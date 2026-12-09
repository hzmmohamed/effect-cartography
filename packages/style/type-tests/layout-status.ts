// Hover/selection status can drive paint, but not layout (MapLibre rejects feature-state there).
import { Expr, Layer } from "../src/index.ts"
import { stops, StopStatus } from "./setup.ts"

export const labels = Layer.symbol("stop-labels", stops, (stop) => ({
  text: stop.route,
  textColor: Expr.match(Expr.status(stops, StopStatus), {
    Idle: "#333333",
    Hovered: "#000000",
    Selected: "#cc3300",
    Disrupted: "#cc0000"
  }),
  // @ts-expect-error "status:stops" is not assignable to LayoutDep
  textSize: Expr.match(Expr.status(stops, StopStatus), { Idle: 12, Hovered: 14, Selected: 16, Disrupted: 16 })
}))
