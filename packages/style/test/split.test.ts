import { createExpression, latest, validateStyleMin } from "@maplibre/maplibre-gl-style-spec"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { Compile, Derivation, Evaluate, Expr, Layer, Split, Style, Theme } from "../src/index.ts"
import * as Color from "../src/internal/color.ts"
import type { Node } from "../src/internal/node.ts"
import { light, load as closureLoad, selectedRoute, stops, StopStatus } from "./fixture.ts"

const load = Derivation.named(stops, "load", {
  input: Schema.Struct({ riders: Schema.Number, capacity: Schema.Number }),
  output: Schema.Number,
  fn: (s) => s.riders / s.capacity
})
const dark = Theme.extend(light, { paper: "#10141a", ink: "#e6edf3", accent: "#ff922b", warning: "#ff6b6b", halo: "#10141a" })

const modeColor = Expr.match(stops.fields.mode, {
  bus: Expr.theme("ink"),
  metro: Expr.theme("accent"),
  microbus: Expr.darken(Expr.theme("muted"), 0.2)
})
const status = Expr.status(stops, StopStatus)

/** Every kind of cut: zoom around data, status around themed data, state, a filter, a label, a step. */
const style = Style.make(
  Layer.background("paper", { color: Expr.theme("paper") }),
  Layer.circle("dots", stops, (s) => ({
    radius: Expr.mul(Expr.interpolate(Expr.zoom, [[10, 2], [16, 8]]), Expr.add(0.5, Expr.clamp(load, 0, 1.5))),
    color: Expr.match(status, {
      Idle: Expr.when(Expr.gt(load, 1), Expr.theme("warning"), modeColor),
      Hovered: Expr.theme("accent"),
      Selected: Expr.darken(Expr.theme("accent"), 0.3)
    }),
    strokeColor: Expr.when(Expr.gt(s.riders, 1000), "#ff00ff", Expr.alpha(Expr.theme("ink"), 0.5)),
    strokeWidth: Expr.step(s.riders, 0, [[500, 1], [1500, 2]]),
    filter: Expr.gt(Expr.add(s.riders, s.capacity), 10),
    visibleWhen: Expr.any(Expr.isNull(Expr.state(selectedRoute)), Expr.eq(s.route, Expr.state(selectedRoute)))
  })),
  Layer.symbol("labels", stops, (s) => ({
    text: Expr.concat(s.name, " · ", Expr.toString(s.riders)),
    textColor: modeColor,
    minzoom: 14
  }))
)

const out = Split.split(style, { placement: "server" })
const plan = JSON.parse(JSON.stringify(out.plan)) as Split.Plan // what crosses the wire
const bake = Split.baker(plan.sources.stops!)

const sample = (() => {
  let seed = 11
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
  const modes = ["bus", "metro", "microbus"] as const
  return Array.from({ length: 400 }, (_, i) => ({
    id: `S${i}`,
    name: `Stop ${i}`,
    route: `R${1 + (i % 4)}`,
    riders: Math.round(rand() * 2400),
    capacity: 100 + Math.round(rand() * 1900),
    mode: modes[i % 3]!
  }))
})()

const paint = (spec: { layers: ReadonlyArray<unknown> }, id: string, key: string, section: "paint" | "layout" = "paint") =>
  ((spec.layers.find((l: any) => l.id === id) as any)[section] as Record<string, unknown>)[key]

const original = (id: string, key: string, section: "paint" | "layout" = "paint"): Node =>
  (style.layers.find((l) => l.id === id) as Layer.Layer)[section][key]!

/** Normalise MapLibre's Color objects and our CSS strings to comparable RGBA. */
const norm = (v: unknown): unknown => {
  if (v && typeof v === "object" && "r" in v) {
    const c = v as { r: number; g: number; b: number; a: number }
    const a = c.a || 1
    return [c.r / a, c.g / a, c.b / a, c.a].map((x, i) => (i < 3 ? Math.round(x * 255) : +x.toFixed(3)))
  }
  if (typeof v === "string" && /^(#|rgb)/.test(v)) {
    const [r, g, b, a] = Color.parse(v)
    return [Math.round(r), Math.round(g), Math.round(b), +a.toFixed(3)]
  }
  return v
}

const specOf = (section: string, type: string, key: string) => (latest as any)[`${section}_${type}`][key]

describe("split compile", () => {
  it("keeps zoom, state and status on the client and bakes only feature data", () => {
    const json = JSON.stringify(plan)
    expect(json).not.toMatch(/"_tag":"(Zoom|State|Status|Token|ColorOp)"/)
    const client = Compile.compileSync(out.client, light).spec
    expect(validateStyleMin(client)).toEqual([])
    const radius = paint(client, "dots", "circle-radius") as Array<unknown>
    expect(radius.slice(0, 3)).toEqual(["interpolate", ["linear"], ["zoom"]])
    expect(radius[4]).toEqual(["*", 2, ["get", "__p_dots_circle-radius"]])
    const color = paint(client, "dots", "circle-color") as Array<unknown>
    expect(JSON.stringify(color)).toContain(`["feature-state","status"]`)
    expect(JSON.stringify(paint(client, "dots", "circle-opacity"))).toContain("global-state")
  })

  it("bakes theme names, never colours, so the plan is the same for every theme", () => {
    const again = Split.split(style, { placement: "server" })
    expect(JSON.stringify(again.plan)).toBe(JSON.stringify(out.plan))
    for (const colour of [...Object.values(light), ...Object.values(dark)]) expect(JSON.stringify(plan)).not.toContain(colour)
    const tokens = plan.sources.stops!.bake.flatMap((b) => b.tokens)
    expect(tokens).toEqual(expect.arrayContaining(["@warning", "@ink", "@accent", "@darken(muted,0.2)", "@alpha(ink,0.5)"]))
    const a = Compile.compileSync(out.client, light).spec
    const b = Compile.compileSync(out.client, dark).spec
    expect(JSON.stringify(paint(a, "dots", "circle-color"))).not.toBe(JSON.stringify(paint(b, "dots", "circle-color")))
  })

  it("shares one baked property between identical subtrees and drops fields the client no longer reads", () => {
    const twice = Style.make(
      Layer.circle("a", stops, () => ({ color: modeColor })),
      Layer.symbol("b", stops, () => ({ textColor: modeColor }))
    )
    const shared = Split.split(twice, { placement: "server" }).plan.sources.stops!.bake
    expect(shared.map((b) => [b.property, b.usedBy])).toEqual([["__p_a_circle-color", ["a.circle-color", "b.text-color"]]])
    const s = plan.sources.stops!
    // riders, capacity, mode and name are all consumed by baked subtrees; route feeds the state comparison
    expect(s.keep).toEqual(["id", "route"])
    expect(s.derive).toEqual([])
  })

  it("parity: the client style over baked fields equals Evaluate of the original, for MapLibre's evaluator", () => {
    for (const theme of [light, dark]) {
      const client = Compile.compileSync(out.client, theme).spec
      const props: Array<[string, string, "paint" | "layout", string]> = [
        ["dots", "circle-radius", "paint", "circle"],
        ["dots", "circle-color", "paint", "circle"],
        ["dots", "circle-stroke-color", "paint", "circle"],
        ["dots", "circle-stroke-width", "paint", "circle"],
        ["labels", "text-color", "paint", "symbol"],
        ["labels", "text-field", "layout", "symbol"]
      ]
      for (const [id, key, section, type] of props) {
        const ml = createExpression(paint(client, id, key, section), `${id}.${key}`, specOf(section, type, key))
        if (ml.result !== "success") throw new Error(`${id}.${key}: ${JSON.stringify(ml.value)}`)
        sample.forEach((p, i) => {
          const zoom = 9 + (i % 9)
          const statusTag = StopStatus.tags[i % 3]!
          const tile = { ...Object.fromEntries(plan.sources.stops!.keep.map((k) => [k, (p as any)[k]])), ...bake(p) }
          const theirs = ml.value.evaluate(
            { zoom } as any,
            { type: "Point", properties: tile } as any,
            { status: statusTag }
          )
          const ours = Evaluate.node(original(id, key, section), { zoom, properties: p, palette: theme, status: { status: statusTag } })
          const t = norm(theirs)
          if (typeof ours === "number") expect(t as number).toBeCloseTo(ours, 9)
          else if (key === "text-field") expect(String((theirs as any).toString?.() ?? theirs)).toBe(ours)
          else expect(t).toEqual(norm(ours))
        })
      }
    }
  })

  it("bakes a feature-only filter into a boolean the client reads", () => {
    const client = Compile.compileSync(out.client, light).spec
    const filter = (client.layers.find((l) => l.id === "dots") as any).filter
    expect(JSON.stringify(filter)).toContain(`["get","__p_dots_filter"]`)
    expect(bake(sample[0]!)["__p_dots_filter"]).toBe(true)
  })

  it("leaves everything on the client for placement client, but lists named derivations for the tile maker", () => {
    const c = Split.split(style, { placement: "client" })
    expect(c.plan.sources.stops!.bake).toEqual([])
    expect(c.plan.sources.stops!.derive).toEqual([{ property: "__load", name: "stops.load" }])
    expect(Split.baker(c.plan.sources.stops!)(sample[0]!)).toEqual({ __load: sample[0]!.riders / sample[0]!.capacity })
  })

  it("keeps a subtree on the client when a theme token is used as a value, not a result", () => {
    const s = Style.make(Layer.circle("c", stops, (st) => ({
      color: Expr.when(Expr.eq(Expr.theme("accent"), "#d9480f"), Expr.theme("ink"), Expr.theme("muted")),
      opacity: Expr.when(Expr.eq(st.mode, "bus"), 1, 0.5)
    })))
    const p = Split.split(s, { placement: "server" }).plan
    expect(p.sources.stops!.bake.map((b) => b.usedBy[0])).toEqual(["c.circle-opacity"])
  })

  it("refuses a closure derivation for a server plan, with a pointer to the fix", () => {
    const s = Style.make(Layer.circle("c", stops, () => ({ radius: closureLoad })))
    expect(() => Split.split(s, { placement: "server" })).toThrow(/Derivation.named/)
  })

  it("reports the client's remaining cost", () => {
    const full = Split.clientCost(Compile.compileSync(style, light).spec)
    const thin = Split.clientCost(Compile.compileSync(out.client, light).spec)
    expect(thin.perFeatureNodes).toBeLessThan(full.perFeatureNodes)
  })
})

describe("named derivations", () => {
  it("resolve by name to the same function the closure runs", () => {
    const f = Derivation.resolve("stops.load")
    for (const p of sample.slice(0, 50)) expect(f(p)).toBe(Evaluate.evaluate(load, { properties: p }))
  })

  it("check their input and output with the Schemas", () => {
    expect(() => Derivation.resolve("stops.load")({ riders: "lots", capacity: 3 })).toThrow(/input does not match/)
    expect(() => Derivation.resolve("stops.nope")).toThrow(/no derivation named "stops.nope"/)
  })

  it("compile like any derived field for local use", () => {
    const s = Style.make(Layer.circle("c", stops, () => ({ radius: load })))
    const c = Compile.compileSync(s, light)
    expect(c.sources.get("stops")!.derivations.map((d) => d.property)).toEqual(["__load"])
  })
})
