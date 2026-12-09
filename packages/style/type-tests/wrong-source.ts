// A field from another source: in JSON this silently reads `null`.
import { Expr, Layer } from "../src/index.ts"
import { routes, stops } from "./setup.ts"

export const dots = Layer.circle("stop-dots", stops, () => ({
  // @ts-expect-error "feature:routes" is not assignable to "feature:stops"
  radius: Expr.when(Expr.eq(routes.fields.name, "Ring"), 8, 4)
}))
