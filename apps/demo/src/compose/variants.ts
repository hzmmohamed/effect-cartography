// How a style evolves and gets shared: every variant is an expression over the
// base style, so a change in the base flows into all of them.
import { Expr, Layer, Style, type Theme } from "@stagemap/style"
import { palettes } from "../examples/palettes.ts"
import { accessible, byZoom } from "../examples/staged/kit.ts"
import { load, stops } from "../examples/staged/model.ts"
import { transit } from "../examples/staged/style.ts"

// v2 adds a layer. Its visibleWhen reads only feature data, so it compiles to a plain filter.
export const crowding = Style.make(
  Layer.circle("crowding-halo", stops, () => ({
    radius: Expr.mul(byZoom(4, 18), Expr.clamp(Expr.sub(load, 0.6), 0, 1)),
    color: Expr.alpha(Expr.theme("warning"), 0.22),
    visibleWhen: Expr.gt(load, 0.8)
  }))
)
export const v2 = transit.pipe(Style.insertBefore("stop-dots", crowding))

// A basemap you don't own, imported from JSON; your layers slot in under its labels.
const basemap = Style.fromJSON({
  version: 8,
  sources: {},
  layers: [
    { id: "land", type: "background", paint: { "background-color": "#e6dfcf" } },
    { id: "place-labels", type: "background", paint: { "background-opacity": 0 } }
  ]
})
export const onBasemap = basemap.pipe(
  Style.insertBefore("place-labels", transit.pipe(Style.remove("paper"), Style.group({ opacity: 0.6 })))
)

// A brand variant is a function of a palette, not a fork of the style file.
export const brand: Theme.Palette = { ...palettes.light, accent: "#0b7285", warning: "#e8590c" }

export interface Variant {
  readonly id: string
  readonly label: string
  readonly what: string
  readonly style: Style.Style<string>
  readonly palette: Theme.Palette
}

export const variants: ReadonlyArray<Variant> = [
  { id: "base", label: "v1 base", what: "transit", style: transit, palette: palettes.light },
  { id: "v2", label: "v2 + crowding", what: "transit.pipe(Style.insertBefore(\"stop-dots\", crowding))", style: v2, palette: palettes.light },
  { id: "a11y", label: "Accessible", what: "transit.pipe(accessible)", style: transit.pipe(accessible), palette: palettes.light },
  { id: "night", label: "Night", what: "same style, Theme = dark", style: transit, palette: palettes.dark },
  { id: "brand", label: "Partner brand", what: "same style, Theme = brand", style: transit, palette: brand },
  { id: "basemap", label: "On a basemap", what: "basemap.pipe(Style.insertBefore(\"place-labels\", …))", style: onBasemap, palette: palettes.light }
]
