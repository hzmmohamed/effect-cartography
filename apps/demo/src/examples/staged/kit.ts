// A reusable "transit kit": small, named pieces that any app (or team) can
// import and recombine. Nothing here knows about the page it ends up on.
import { Expr, Layer, Style } from "@stagemap/style"
import { load, routes, selectedRoute, StopStatus, stops } from "./model.ts"

type Mode = "bus" | "metro" | "microbus"

/** Grows with zoom. A plain value: scale it, add to it, reuse it anywhere. */
export const byZoom = (z10: number, z16: number) => Expr.interpolate(Expr.zoom, [[10, z10], [16, z16]])

/** One colour rule for every mode; a new mode won't compile until it has a colour. */
export const modeColor = <D extends Expr.Dep>(mode: Expr.Expr<Mode, D>) =>
  Expr.match(mode, { metro: Expr.theme("accent"), bus: Expr.theme("ink"), microbus: Expr.theme("muted") })

/** "No route picked, or this one": reads app state, so it only ever repaints. */
export const onSelectedRoute = <D extends Expr.Dep>(route: Expr.Expr<string, D>) =>
  Expr.any(Expr.isNull(Expr.state(selectedRoute)), Expr.eq(route, Expr.state(selectedRoute)))

export const routeLines = Style.make(
  Layer.line("route-casing", routes, (route) => ({
    color: Expr.theme("halo"),
    width: byZoom(4, 12),
    cap: "round",
    join: "round",
    visibleWhen: onSelectedRoute(route.id)
  })),
  Layer.line("route-lines", routes, (route) => ({
    color: modeColor(route.mode),
    width: byZoom(2, 7),
    cap: "round",
    join: "round",
    visibleWhen: onSelectedRoute(route.id)
  }))
)

const status = Expr.status(stops, StopStatus)

export const stopDots = Style.make(
  Layer.circle("stop-dots", stops, (stop) => ({
    // the zoom curve sits inside arithmetic; the compiler hoists it for MapLibre
    radius: Expr.mul(byZoom(1.5, 6), Expr.add(0.5, Expr.clamp(load, 0, 1.5))),
    color: Expr.match(status, {
      Idle: Expr.when(Expr.gt(load, 1), Expr.theme("warning"), modeColor(stop.mode)),
      Hovered: Expr.theme("accent"),
      Selected: Expr.theme("accent")
    }),
    strokeColor: Expr.match(status, {
      Idle: Expr.theme("halo"),
      Hovered: Expr.theme("halo"),
      Selected: Expr.darken(Expr.theme("accent"), 0.35)
    }),
    strokeWidth: Expr.match(status, { Idle: 0.5, Hovered: 2, Selected: 3 }),
    visibleWhen: onSelectedRoute(stop.route)
  })),
  Layer.symbol("stop-labels", stops, (stop) => ({
    text: stop.name,
    font: ["Open Sans Semibold"],
    textSize: 11,
    textOffset: [0, 1.2],
    textAnchor: "top",
    textColor: Expr.theme("ink"),
    haloColor: Expr.theme("halo"),
    haloWidth: 1.5,
    minzoom: 14,
    visibleWhen: onSelectedRoute(stop.route)
  }))
)

/** A style transformer: thicker lines for low-vision users, through every zoom stop. */
export const accessible = Style.mapProperty("line", "width", Expr.scale(1.5))
