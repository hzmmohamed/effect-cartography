// A style over the remote server's layers, typed by the generated Sources
// (pnpm --filter demo gen:tilejson). tsc checks it like any other source:
import { Expr, Layer, Style } from "@stagemap/style"
import { routes, stops } from "./generated/remote-sources.ts"

export const remoteStyle = Style.make(
  Layer.line("remote-routes", routes, () => ({ width: 2, color: Expr.theme("muted") })),
  Layer.circle("remote-stops", stops, (s) => ({
    // `riders` and `capacity` are Schema.Number in vector_layers, so arithmetic type-checks
    radius: Expr.add(2, Expr.mul(4, Expr.clamp(Expr.div(s.riders, s.capacity), 0, 1.5))),
    color: Expr.when(Expr.gt(s.riders, s.capacity), Expr.theme("warning"), Expr.theme("ink"))
  }))
)

// @ts-expect-error: `mode` is a String field; it can't be divided
export const wrong = Layer.circle("bad", stops, (s) => ({ radius: Expr.div(s.mode, 2) }))
