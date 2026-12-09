/** The demo style's map layers and data, as every toy here uses them. */
import { Expr, Layer, type Theme } from "@stagemap/style"
import { center, generate, routeIds } from "../../../apps/demo/src/data.ts"
import { palettes } from "../../../apps/demo/src/examples/palettes.ts"
import { routeLines, stopDots } from "../../../apps/demo/src/examples/staged/kit.ts"
import type { Feature } from "./Lower.ts"

export { center, palettes, routeIds }

const paper = Layer.background("paper", { color: Expr.theme("paper") })

/** Paper, route casings, route lines, stop dots: the demo style without its labels. */
export const layers: ReadonlyArray<Layer.Layer> = [
  paper,
  ...routeLines.layers.filter((l): l is Layer.Layer => l._tag === "Layer"),
  ...stopDots.layers.filter((l): l is Layer.Layer => l._tag === "Layer" && l.type === "circle")
]

export const data = (stops: number): Readonly<Record<string, ReadonlyArray<Feature>>> => {
  const net = generate(stops)
  return { stops: net.stops as unknown as ReadonlyArray<Feature>, routes: net.routes as unknown as ReadonlyArray<Feature> }
}

export const variants = { focus: "Hovered", active: "Selected" } as const
export type Palette = Theme.Palette
