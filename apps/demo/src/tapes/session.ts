// The demo session as a tape, and what its references resolve to. Pure: the
// Tapes page, the golden tests and the budget checks all import it.
import { Budget, Compile, Tape, Target } from "@stagemap/style"
import { center, generate, type Network } from "../data.ts"
import { palettes, type ThemeName } from "../examples/palettes.ts"
import { routes, selectedRoute, StopStatus, stops } from "../examples/staged/model.ts"
import { transit } from "../examples/staged/style.ts"

export const targets = {
  web: Target.maplibreGL(6),
  native: Target.maplibreReactNative11,
  legacy: Target.maplibreNativeLegacy
} as const
export type TargetKey = keyof typeof targets

export const STOPS = 2_000
const networks = new Map<number, Network>()
export const network = (n = STOPS): Network => {
  let net = networks.get(n)
  if (!net) networks.set(n, net = generate(n))
  return net
}

/** Style refs are theme names: `light`, `dark`. */
export const compileFor = (target: Target.Target, theme: ThemeName) =>
  Compile.compileSync(transit, palettes[theme], { target, transition: { duration: 0, delay: 0 } })

/** Everything a demo tape refers to, compiled for one target. */
export const libraryFor = (target: Target.Target) => {
  const net = network()
  return Tape.library({
    styles: (ref) => (ref === "light" || ref === "dark" ? compileFor(target, ref) : undefined),
    statuses: [StopStatus],
    states: [selectedRoute],
    data: { [`routes@${STOPS}`]: net.routes, [`stops@${STOPS}`]: net.stops }
  })
}

const at = (frame: number, event: Tape.Event): Tape.Entry => ({ frame, event })

/**
 * Four seconds at 60 Hz: load, hover and select a stop, pan, filter to a
 * route, go dark, zoom in, deselect, clear the filter, back to light.
 */
export const demoTape = (): Tape.Tape => {
  const net = network()
  const stop = net.stops[3]!.properties.id
  return {
    hz: 60,
    frames: 240,
    start: "light",
    events: [
      at(0, { _tag: "Load", source: "routes", ref: `routes@${STOPS}`, hash: Tape.hashData(net.routes), features: net.routes.length }),
      at(0, { _tag: "Load", source: "stops", ref: `stops@${STOPS}`, hash: Tape.hashData(net.stops), features: net.stops.length }),
      at(30, { _tag: "Pointer", kind: "move", x: 420, y: 300 }),
      at(30, { _tag: "SetStatus", source: "stops", id: stop, status: "status", tag: "Hovered" }),
      at(45, { _tag: "Pointer", kind: "down", x: 420, y: 300 }),
      at(45, { _tag: "SetStatus", source: "stops", id: stop, status: "status", tag: "Selected" }),
      at(60, { _tag: "Camera", lng: center[0] + 0.02, lat: center[1], zoom: 12 }),
      at(90, { _tag: "SetState", key: "selectedRoute", value: "R2" }),
      at(120, { _tag: "Restyle", ...restyleRef("dark") }),
      at(150, { _tag: "Camera", lng: center[0] + 0.02, lat: center[1], zoom: 13 }),
      at(180, { _tag: "SetStatus", source: "stops", id: stop, status: "status", tag: "Idle" }),
      at(200, { _tag: "SetState", key: "selectedRoute", value: null }),
      at(220, { _tag: "Restyle", ...restyleRef("light") })
    ]
  }
}

/** A restyle event's fields, hashed on the web target (the one the demo records on). */
export const restyleRef = (ref: ThemeName) => {
  const c = compileFor(targets.web, ref)
  return { ref, hash: Tape.hashStyle(c), target: c.target.name }
}

// ── budget hints for the demo data ───────────────────────────────────────────

const extentOf = (coords: ReadonlyArray<readonly [number, number]>): readonly [number, number, number, number] => {
  const xs = coords.map((c) => c[0])
  const ys = coords.map((c) => c[1])
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

/**
 * Sizes of the demo network for `Budget.estimate`. `peak: 4.5` says the busiest
 * tile is 4.5 times denser than the average: the routes radiate from the
 * centre (fitted on bench-tiles' z14 rows, see Budget.formulas).
 */
export const hints = (n = STOPS): Budget.Hints => {
  const net = network(n)
  const verts = net.routes[0]!.geometry.coordinates.length
  return {
    features: { stops: net.stops.length, routes: net.routes.length },
    vertices: { routes: verts },
    distinct: { stops: { route: net.routes.length }, routes: { id: net.routes.length } },
    sample: { stops: net.stops[0]!, routes: net.routes[0]! },
    extent: {
      stops: extentOf(net.stops.map((s) => s.geometry.coordinates)),
      routes: extentOf(net.routes.flatMap((r) => r.geometry.coordinates))
    },
    peak: { stops: 4.5, routes: 1 },
    zoom: 14,
    viewport: [1200, 800]
  }
}

export const budgets = { web: Budget.web, handheld: Budget.handheld } as const

/** The demo style's budget report on a target, for `n` stops. */
export const budgetReport = (budget: Budget.Budget, n = STOPS, target: Target.Target = targets.web) =>
  Compile.compileSync(transit, palettes.light, { target, budget, hints: hints(n) }).report.budget!

export { routes, stops }
