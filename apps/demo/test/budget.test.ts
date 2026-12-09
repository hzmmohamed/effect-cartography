/// <reference types="node" />
// The budget formulas against what this repository measured: bench JSON in
// src/generated/ and the PocketJS toys' results.json. Budget.formulas quotes
// these checks; if a bench is re-run and moves, this test says which formula
// no longer holds.
import { readFileSync } from "node:fs"
import { Budget, Compile, Expr, Layer, Style, ZoomError } from "@stagemap/style"
import { describe, expect, it } from "vitest"
import { palettes } from "../src/examples/palettes.ts"
import { routeLines, stopDots } from "../src/examples/staged/kit.ts"
import { budgetReport, budgets, hints, network } from "../src/tapes/session.ts"
import { transit } from "../src/examples/staged/style.ts"

const json = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"))
const tiles = json("../src/generated/bench-tiles.json") as {
  rows: ReadonlyArray<{ stops: number; tier: string; z: number; bytesPerTile: number; featuresPerTile: number; geojsonBytes: number }>
}
const toy = json("../../../experiments/pocketjs/target/results.json") as {
  report: { zoom: ReadonlyArray<{ layer: string; property: string; worst: number; at: number }> }
  rows: ReadonlyArray<{ stops: number; nodes: number; buildCalls: number; wasmMemoryMB: number }>
}
const toyBudget = json("../../../experiments/pocketjs/budget.json") as {
  verdicts: ReadonlyArray<{ nodes: number; active: Record<string, number> }>
}

/** What toy 1 lowered: paper, casings, route lines, stop dots (no labels). */
const toyStyle = Style.concatAll(
  Style.make(Layer.background("paper", { color: Expr.theme("paper") })),
  routeLines,
  Style.make(...stopDots.layers.filter((l): l is Layer.Layer => l._tag === "Layer" && l.type === "circle"))
)
const nodeTree = (n: number) =>
  Compile.compileSync(toyStyle, palettes.light, { budget: Budget.ax333.standard, hints: hints(n) }).report.budget!

const within = (got: number, want: number, tolerance: number) =>
  expect(Math.abs(got / want - 1), `${got} vs ${want}`).toBeLessThanOrEqual(tolerance)

describe("maplibre model vs bench-tiles.json", () => {
  it("GeoJSON memory: features × sample JSON size", () => {
    for (const n of [10_000, 50_000]) {
      const measured = tiles.rows.find((r) => r.stops === n)!.geojsonBytes
      within(budgetReport(Budget.web, n).total.memoryBytes!, measured, 0.05)
    }
  })

  it("busiest z14 tile: features (peak 4.5) and bytes a feature (10 + 8 × fields)", () => {
    for (const n of [10_000, 50_000]) {
      const raw = tiles.rows.find((r) => r.stops === n && r.tier === "raw" && r.z === 14)!
      const share = budgetReport(Budget.web, n).layers.find((l) => l.id === "stop-dots")!.estimate.bytesPerTile!
      const kept = new Set(["id", ...Compile.compileSync(transit, palettes.light).report.fields["stops"]!]).size
      within(share / (Budget.constants.mvtFeatureBytes + Budget.constants.mvtFieldBytes * kept), raw.featuresPerTile, 0.05)
    }
    for (const row of tiles.rows.filter((r) => r.tier === "raw")) {
      within(row.bytesPerTile / row.featuresPerTile, Budget.constants.mvtFeatureBytes + Budget.constants.mvtFieldBytes * 6, 0.05)
    }
    for (const row of tiles.rows.filter((r) => r.tier === "derived" && r.z === 14)) {
      within(row.bytesPerTile / row.featuresPerTile, Budget.constants.mvtFeatureBytes + Budget.constants.mvtFieldBytes * 7, 0.07)
    }
  })

  it("a route filter at 50k is the profile's 325 ms, over the 100 ms web budget", () => {
    const b = budgetReport(budgets.web, 50_000)
    const route = b.interactions.find((i) => i.name === "setState(selectedRoute)")!
    within(route.ms!, 325, 0.01)
    within((200_000 * Budget.constants.workerUsPerFeature) / 1000, 1193, 0.1) // gpu-tiers, 200k
    expect(b.checks.find((c) => c.limit === "msPerChange")!.status).toBe("over")
    expect(budgetReport(budgets.web, 2_000).status).toBe("pass")
  })
})

describe("node-tree model vs PocketJS toy 1", () => {
  it("nodes: one per stop and segment, 36 groups, background and world", () => {
    expect(nodeTree(600).total.nodes).toBe(toyBudget.verdicts[0]!.nodes) // 1,574
  })

  it("memory and the level-change rebuild, at three sizes", () => {
    for (const row of toy.rows) {
      const b = nodeTree(row.stops)
      within(b.total.memoryBytes! / (1024 * 1024), row.wasmMemoryMB, 0.03)
      within(b.interactions.find((i) => i.name === "level change")!.ops, row.buildCalls, 0.025)
    }
  })

  it("operations per interaction", () => {
    const ops = Object.fromEntries(nodeTree(600).interactions.map((i) => [i.name, i.ops]))
    const measured = toyBudget.verdicts[0]!.active
    expect(ops["setState(selectedRoute)"]).toBe(measured["route filter"])
    expect(ops["setStatus(stops)"]! * 2).toBe(measured["hover + select"])
    expect(ops["theme"]).toBe(measured["theme"])
    expect(ops["pan or zoom inside a level"]).toBe(measured["pan"])
  })

  it("zoom error: the toy's figures at z12.95, and the supremum just before z13", () => {
    const sample = network(600)
    for (const z of toy.report.zoom) {
      const layer = toyStyle.layers.find((l) => l.id === z.layer) as Layer.Layer
      const properties = layer.source!.id === "stops" ? sample.stops[0]!.properties : sample.routes[0]!.properties
      const e = ZoomError.errorAt(layer.paint[z.property]!, 12, z.at, "scale", properties)!
      expect(e).toBeCloseTo(z.worst, 6)
    }
    const report = nodeTree(600).zoom.find((z) => z.layer === "route-casing")!
    const level12 = report.levels.find((l) => l.level === 12)!
    expect(level12.worst).toBeCloseTo(2 * (4 + (8 * 2) / 6) / (4 + (8 * 3) / 6) - 1, 9) // 66.7%
  })

  it("the handheld budget: 600 stops are over on nodes, a level change and zoom; memory fits", () => {
    const b = budgetReport(budgets.handheld, 600)
    expect(b.checks.filter((c) => c.status === "over").map((c) => c.limit).sort()).toEqual(["nodes", "opsPerChange", "zoomError"])
  })
})
