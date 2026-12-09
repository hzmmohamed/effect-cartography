import { createExpression, latest, validateStyleMin } from "@maplibre/maplibre-gl-style-spec"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { Compile, Evaluate, Expr, Layer, Style, Theme } from "../src/index.ts"
import { light, load, selectedRoute, Stop, stops, StopStatus, style } from "./fixture.ts"

const compiled = Compile.compileSync(style, light)
const layer = (id: string) => compiled.spec.layers.find((l) => l.id === id) as any

describe("compile", () => {
  it("emits style JSON that MapLibre's own validator accepts", () => {
    expect(validateStyleMin(compiled.spec)).toEqual([])
  })

  it("collects sources from layers and declares state with defaults", () => {
    expect(compiled.spec.sources.stops).toMatchObject({ type: "geojson", promoteId: "id" })
    expect(compiled.spec.state).toEqual({ selectedRoute: { default: null } })
  })

  it("hoists a zoom curve out of an arithmetic expression", () => {
    const radius = layer("stop-dots").paint["circle-radius"]
    expect(radius[0]).toBe("interpolate")
    expect(radius[2]).toEqual(["zoom"])
    expect(radius[4]).toEqual(["*", 2, ["+", 0.5, ["min", ["max", ["get", "__load"], 0], 1]]])
  })

  it("compiles a state-dependent visibleWhen to paint opacity, not a filter", () => {
    const l = layer("stop-dots")
    expect(l.filter).toBeUndefined()
    expect(l.paint["circle-opacity"][0]).toBe("case")
    expect(compiled.report.state).toEqual([
      { key: "selectedRoute", readBy: ["stop-dots.opacity", "stop-dots.strokeOpacity"], cost: "per-feature" }
    ])
  })

  it("lowers a state-dependent visibleWhen to a global-state filter on request", () => {
    const out = Compile.compileSync(style, light, { visibleWhen: "filter" })
    expect((out.spec.layers[1] as any).filter[0]).toBe("any")
    expect((out.spec.layers[1] as any).paint["circle-opacity"]).toBeUndefined()
    expect(out.report.state[0]!.cost).toBe("re-tile")
    expect(validateStyleMin(out.spec)).toEqual([])
  })

  it("compiles a data-only visibleWhen to a filter", () => {
    const s = Style.make(Layer.circle("big", stops, (s) => ({ visibleWhen: Expr.gt(s.riders, 100) })))
    expect((Compile.compileSync(s, light).spec.layers[0] as any).filter).toEqual([">", ["get", "riders"], 100])
  })

  it("folds theme tokens and colour maths at compile time", () => {
    const color = layer("stop-dots").paint["circle-color"]
    expect(JSON.stringify(color)).toContain(`"#98320b"`) // darken(accent, 0.3)
    expect(JSON.stringify(color)).not.toContain("Token")
  })

  it("records derivations and the fields each source needs", () => {
    expect(compiled.sources.get("stops")!.derivations.map((d) => d.field)).toEqual(["load"])
    expect(compiled.report.fields).toEqual({ stops: ["load", "mode", "route"] })
  })

  it("reads the Theme from the Effect context", async () => {
    const dark = Theme.extend(light, { paper: "#11151c" })
    const program = Compile.compile(style).pipe(Effect.provideService(Theme.Theme, dark))
    const out = await Effect.runPromise(program)
    expect((out.spec.layers[0] as any).paint["background-color"]).toBe("#11151c")
  })

  it("fails with a typed error when a token is missing", async () => {
    const broken = { ...light, accent: undefined } as unknown as Theme.Palette
    const exit = await Effect.runPromise(
      Compile.compile(style).pipe(Effect.provideService(Theme.Theme, broken), Effect.flip)
    )
    expect(exit._tag).toBe("CompileError")
    expect(exit.message).toContain(`no token "accent"`)
  })
})

describe("style algebra", () => {
  it("concat is associative and empty is its identity", () => {
    const a = Style.make(Layer.background("a", {}))
    const b = Style.make(Layer.background("b", {}))
    const c = Style.make(Layer.background("c", {}))
    const ids = (s: Style.Style<string>) => Style.ids(s)
    expect(ids(Style.concat(Style.concat(a, b), c))).toEqual(ids(Style.concat(a, Style.concat(b, c))))
    expect(ids(Style.concat(Style.empty, a))).toEqual(ids(a))
  })

  it("mapProperty rewrites through zoom curves", () => {
    const thick = style.pipe(Style.mapProperty("circle", "radius", Expr.scale(2)))
    const radius = (Compile.compileSync(thick, light).spec.layers[1] as any).paint["circle-radius"]
    expect(radius[0]).toBe("interpolate")
    expect(radius[4][0]).toBe("*")
  })

  it("group gates every layer on state without re-tiling", () => {
    const grouped = style.pipe(Style.group({ visibleWhen: Expr.eq(Expr.state(selectedRoute), "R1") }))
    const out = Compile.compileSync(grouped, light)
    expect(out.report.state.every((s) => s.cost !== "re-tile")).toBe(true)
    expect(validateStyleMin(out.spec)).toEqual([])
  })
})

describe("evaluate (the JS interpreter) agrees with MapLibre", () => {
  const radius = Expr.mul(Expr.interpolate(Expr.zoom, [[10, 2], [16, 8]]), Expr.add(0.5, Expr.clamp(load, 0, 1)))
  const json = (Compile.compileSync(
    Style.make(Layer.circle("x", stops, () => ({ radius }))),
    light
  ).spec.layers[0] as any).paint["circle-radius"]
  const ml = createExpression(json, "layers[0].paint.circle-radius", (latest as any).paint_circle["circle-radius"])
  if (ml.result !== "success") throw new Error(JSON.stringify(ml.value))

  it("for 500 generated features and zooms", () => {
    let seed = 7
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
    for (let i = 0; i < 500; i++) {
      const props = { riders: Math.round(rand() * 2000), capacity: 100 + Math.round(rand() * 1900) }
      const zoom = 8 + rand() * 10
      const ours = Evaluate.evaluate(radius, { zoom, properties: props })
      const theirs = ml.value.evaluate(
        { zoom } as any,
        { type: "Point", properties: { ...props, __load: props.riders / props.capacity } } as any
      )
      expect(ours).toBeCloseTo(theirs, 9)
    }
  })

  it("respects state and status", () => {
    const visible = compiled.visibility.get("stop-dots")!
    const props = { route: "R2" }
    expect(Evaluate.node(visible, { properties: props, state: { selectedRoute: null } })).toBe(true)
    expect(Evaluate.node(visible, { properties: props, state: { selectedRoute: "R1" } })).toBe(false)
    expect(StopStatus.Hovered._tag).toBe("Hovered")
    expect(Stop.fields.mode).toBeDefined()
  })
})
