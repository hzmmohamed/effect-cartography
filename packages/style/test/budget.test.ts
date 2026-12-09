import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { Budget, Compile, Expr, Layer, Style, Target, Theme, ZoomError } from "../src/index.ts"
import { light, stops, style } from "./fixture.ts"

const sample = {
  geometry: { type: "Point", coordinates: [31.2, 30] },
  properties: { id: "S1", name: "stop 1", route: "R1", riders: 300, capacity: 600, mode: "bus" }
}
const hints: Budget.Hints = {
  features: { stops: 600 },
  distinct: { stops: { route: 12 } },
  sample: { stops: sample },
  extent: { stops: [31.0, 29.9, 31.4, 30.2] },
  viewport: [1200, 800],
  zoom: 14
}

const compileWith = (budget: Budget.Budget, h: Budget.Hints = hints, target = Target.maplibreGL(6)) =>
  Compile.compileSync(style, light, { budget, hints: h, target }).report.budget!

describe("Budget presets", () => {
  it("carry AX333's published gates and the PSP's arena", () => {
    expect(Budget.ax333.standard.limits).toEqual({ opsPerIdleFrame: 12, opsPerChange: 220, nodes: 400, memoryBytes: 8 * 1024 * 1024 })
    expect(Budget.ax333.hard.limits).toMatchObject({ opsPerIdleFrame: 1, opsPerChange: 25, nodes: 145 })
    expect(Budget.ax333.extreme.limits).toMatchObject({ opsPerIdleFrame: 0, opsPerChange: 18, nodes: 125 })
    expect(Budget.handheld.limits).toMatchObject({ ...Budget.ax333.hard.limits, zoomError: 0.25 })
    expect(Budget.handheld.source).toContain("zoomError: chosen")
    expect(Budget.web.limits).toEqual({ msPerChange: 100, bytesPerTile: 500_000 })
  })
})

describe("Budget formulas", () => {
  it("node tree: a node per feature, a group per visibility class, world and root", () => {
    const b = compileWith(Budget.ax333.standard)
    const dots = b.layers.find((l) => l.id === "stop-dots")!
    expect(dots.estimate.nodes).toBe(600 + 12) // 600 stops + 12 route groups
    expect(b.layers.find((l) => l.id === "paper")!.estimate.nodes).toBe(1)
    expect(b.total.nodes).toBe(1 + 612 + 2)
    expect(b.total.memoryBytes).toBe(0.7 * 1024 * 1024 + 615 * 3 * 1024)
    const ops = Object.fromEntries(b.interactions.map((i) => [i.name, i.ops]))
    expect(ops).toEqual({
      "setState(selectedRoute)": 12,
      "setStatus(stops)": 1,
      theme: 1,
      "pan or zoom inside a level": 3,
      "level change": 5 * 615 + 2000
    })
    expect(b.total.opsPerChange).toBe(5 * 615 + 2000)
    expect(b.total.opsPerIdleFrame).toBe(0)
  })

  it("node tree: line layers cost a node per segment", () => {
    const routes = Style.make(Layer.background("paper", { color: Expr.theme("paper") }))
    const withLines = Style.concat(routes, style)
    const b = Compile.compileSync(withLines, light, { budget: Budget.ax333.hard, hints }).report.budget!
    expect(b.total.nodes).toBe(1 + 1 + 612 + 2)
  })

  it("maplibre: worker time per state change is features × 6.5 µs; status is one feature-state call", () => {
    const b = compileWith(Budget.web, { ...hints, features: { stops: 50_000 } })
    const route = b.interactions.find((i) => i.name === "setState(selectedRoute)")!
    expect(route.ms).toBeCloseTo(50_000 * 0.0065, 6) // 325 ms: the profile's figure (docs/ideas.md)
    expect(route.ops).toBe(1)
    expect(b.interactions.find((i) => i.name === "setStatus(stops)")!.ops).toBe(1)
    expect(b.total.msPerChange).toBeCloseTo(325, 6)
    expect(b.checks.find((c) => c.limit === "msPerChange")).toMatchObject({ status: "over", max: 100 })
    expect(b.checks.find((c) => c.limit === "msPerChange")!.reason).toMatch(/325 ms > 100 ms \(3\.3×\): setState\(selectedRoute\)/)
  })

  it("maplibre: the calls on native are the lowered ones the compiler lists", () => {
    const b = compileWith(Budget.web, hints, Target.maplibreReactNative11)
    expect(b.interactions.find((i) => i.name === "setState(selectedRoute)")!.ops).toBe(2) // circle-opacity, circle-stroke-opacity
  })

  it("maplibre: bytes per tile, draw calls and GeoJSON memory", () => {
    const b = compileWith(Budget.web)
    const span = 360 / 2 ** 14
    const share = (span * span * Math.cos((30.05 * Math.PI) / 180)) / (0.4 * 0.3)
    const kept = new Set(["id", ...Compile.compileSync(style, light).report.fields["stops"]!]).size
    expect(b.layers.find((l) => l.id === "stop-dots")!.estimate.bytesPerTile).toBeCloseTo(600 * share * (10 + 8 * kept), 6)
    expect(b.layers.find((l) => l.id === "stop-dots")!.estimate.drawCalls).toBe((3 + 1) * (2 + 1))
    expect(b.layers.find((l) => l.id === "paper")!.estimate.drawCalls).toBe(1)
    expect(b.total.memoryBytes).toBe(600 * JSON.stringify({ type: "Feature", ...sample }).length)
  })

  it("labels each limit pass or over, per layer and in total, and lists missing hints", () => {
    const b = compileWith(Budget.ax333.hard, { features: { stops: 600 } })
    expect(b.status).toBe("over")
    const nodes = b.checks.find((c) => c.limit === "nodes")!
    expect(nodes.status).toBe("over")
    expect(nodes.reason).toMatch(/^604 > 145 \(4\.2×\)/)
    expect(b.layers.find((l) => l.id === "stop-dots")!.status).toBe("over")
    expect(b.layers.find((l) => l.id === "paper")!.status).toBe("pass")
    expect(b.missing).toEqual(["distinct.stops.route", "sample.stops"])
    const small = compileWith(Budget.ax333.standard, { ...hints, features: { stops: 100 } })
    expect(small.checks.find((c) => c.limit === "nodes")!.status).toBe("pass")
  })

  it("is only there when asked for, and works through the Effect API", () => {
    expect(Compile.compileSync(style, light).report.budget).toBeUndefined()
    const out = Effect.runSync(Compile.compile(style, { budget: Budget.web, hints }).pipe(Effect.provideService(Theme.Theme, light)))
    expect(out.report.budget?.budget.name).toBe(Budget.web.name)
  })

  it("documents every formula with what it was checked against", () => {
    for (const f of Budget.formulas) expect(f.checked.length).toBeGreaterThan(10)
    const quantities = new Set(Budget.formulas.map((f) => f.quantity.split(" ")[0]))
    for (const limit of ["nodes", "drawCalls", "memoryBytes", "bytesPerTile", "opsPerChange", "opsPerIdleFrame", "msPerChange", "zoomError"]) {
      expect(quantities.has(limit), limit).toBe(true)
    }
  })
})

describe("ZoomError", () => {
  // interpolate(zoom, 10 → 2, 16 → 8): 4 at z12, 5 at z13
  const curve = Style.make(Layer.circle("dots", stops, () => ({ radius: Expr.interpolate(Expr.zoom, [[10, 2], [16, 8]]) })))

  it("a scaled level overshoots by 2·v(L)/v(L+1) − 1 just before the next level", () => {
    const [dots] = ZoomError.compute(curve, { levels: [12, 13] })
    expect(dots!.worst).toBeCloseTo(2 * 4 / 5 - 1, 9) // 60%
    expect(dots!.at).toBeCloseTo(13, 9)
  })

  it("holding the level's value undershoots by 1 − v(L)/v(z)", () => {
    const [dots] = ZoomError.compute(curve, { levels: [12, 13], mode: "hold" })
    expect(dots!.worst).toBeCloseTo(1 - 4 / 5, 9)
  })

  it("half-levels cut the error", () => {
    const whole = ZoomError.compute(curve, { levels: [10, 16] })[0]!.worst
    const half = ZoomError.compute(curve, { levels: [10, 16], step: 0.5 })[0]!.worst
    expect(half).toBeLessThan(whole / 2)
    expect(ZoomError.compute(curve, { levels: [10, 16], step: 0.5 })[0]!.levels).toHaveLength(12)
  })

  it("a size that reads feature fields cancels out of the ratio when it multiplies the curve", () => {
    const radius = (n: number) => ZoomError.errorAt(style.layers[1]!._tag === "Layer" ? style.layers[1]!.paint["circle-radius"]! : Expr.lit(0).node, 12, 12.95, "scale", { riders: n, capacity: 600 })
    expect(radius(100)).toBeCloseTo(radius(500)!, 9)
  })

  it("is part of a node-tree budget and checked against its limit", () => {
    const b = compileWith(Budget.handheld)
    expect(b.zoom.map((z) => [z.layer, z.property])).toEqual([["stop-dots", "circle-radius"]])
    expect(b.checks.find((c) => c.limit === "zoomError")).toMatchObject({ status: "over", max: 0.25 })
  })
})
