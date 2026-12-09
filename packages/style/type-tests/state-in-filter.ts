// A filter that reads app state would rebuild tiles on every change.
import { Expr, Layer } from "../src/index.ts"
import { selectedRoute, stops } from "./setup.ts"

export const dots = Layer.circle("stop-dots", stops, (stop) => ({
  // @ts-expect-error "state" is not assignable to LayoutDep: use visibleWhen (repaint only)
  filter: Expr.eq(stop.route, Expr.state(selectedRoute))
}))

// The fix the error points to: same condition, paint-only.
export const fixed = Layer.circle("stop-dots", stops, (stop) => ({
  visibleWhen: Expr.eq(stop.route, Expr.state(selectedRoute))
}))
