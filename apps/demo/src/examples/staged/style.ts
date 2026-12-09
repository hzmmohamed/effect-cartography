// The app's style: composed from the kit, themed by whatever Theme is provided.
import { Expr, Layer, Style } from "@stagemap/style"
import { routeLines, stopDots } from "./kit.ts"

export const GLYPHS = "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf"

export const transit = Style.concatAll(
  Style.make(Layer.background("paper", { color: Expr.theme("paper") })),
  routeLines,
  stopDots
).pipe(Style.withGlyphs(GLYPHS))
