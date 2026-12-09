import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { Compile, Evaluate, Expr, Gpu, Layer, Recorder, Runtime, Source, State, Status, Style, Target, Theme } from "../src/index.ts"
import type { Node } from "../src/internal/node.ts"
import { light, selectedRoute, StopStatus, stops, style } from "./fixture.ts"

const dark = Theme.extend(light, { paper: "#10141a", ink: "#e6edf3", accent: "#ff922b", warning: "#ff6b6b" })
const gpu = (s: Style.Style<string>, options: Partial<Target.GpuOptions> = {}) =>
  Compile.compileSync(s, light, { target: Target.gpu(options) })

// ── a JS mirror of one gpu layer, the way the shader sees a feature ───────────

type Env = {
  readonly zoom: number
  readonly state: Readonly<Record<string, unknown>>
  readonly status: Readonly<Record<string, string>>
  readonly palette: Theme.Palette
}

/** Upload one feature through the real column builder, then run the IR in the mirror. */
const shaderSide = (plan: Gpu.LayerPlan, properties: Record<string, unknown>, env: Env) => {
  const dict = new Gpu.Encode.Dictionary(plan.dictionary)
  const cols = Gpu.Columns.build(plan, dict, [{ geometry: { type: "Point", coordinates: [31, 30] }, properties }])
  if (cols.features === 0) return undefined // dropped at upload
  const mirror: Gpu.Mirror.Env = {
    zoom: env.zoom,
    attr: (s) => {
      const a = cols.attrs[s]!
      return plan.attributes[s]!.ty === "color" ? [a[0]!, a[1]!, a[2]!, a[3]!] : a[0]!
    },
    state: (s) => {
      const slot = plan.state[s]!
      return Gpu.Encode.encode(dict, slot.key in env.state ? env.state[slot.key] : slot.initial)
    },
    theme: (s) => Gpu.Encode.rgba(Evaluate.node(plan.theme[s]!.node, { palette: env.palette })),
    status: (c) => {
      const ch = plan.status[c]!
      return Math.max(0, ch.tags.indexOf(env.status[ch.name] ?? ch.initial))
    }
  }
  return (ir: Gpu.Ir.Ir) => Gpu.Mirror.run(ir, mirror)
}

const close = (a: unknown, b: unknown): boolean => {
  if (typeof a === "number" && typeof b === "number") {
    return (Number.isNaN(a) && Number.isNaN(b)) || Math.abs(a - b) <= 1e-5 * Math.max(1, Math.abs(b))
  }
  if (Array.isArray(a) && Array.isArray(b)) return a.every((x, i) => close(x, b[i]))
  return a === b
}

/** Evaluate's answer, in the shader's terms (colours as RGBA in 0..1). */
const reference = (n: Node, ty: Gpu.Ir.Ty, properties: Record<string, unknown>, env: Env) => {
  const v = Evaluate.node(n, { zoom: env.zoom, properties, state: env.state, status: env.status, palette: env.palette })
  return ty === "color" ? Gpu.Encode.rgba(v) : ty === "bool" ? Boolean(v) : v
}

// ── a small random generator: features, environments, expressions ─────────────

const rng = (seed: number) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647)

const Thing = Schema.Struct({ id: Schema.String, a: Schema.Number, b: Schema.Number, s: Schema.String })
const things = Source.geojson("things", { schema: Thing, geometry: "Point", idField: "id" })
const Pick = Status.define("pick", ["Off", "Hover", "On"])
const level = State.key("level", Schema.Number, 2)
const tag = State.key("tag", Schema.NullOr(Schema.String), null)
const strings = ["x", "y", "z"] as const
const palettes = [light, dark]

/** Dyadic numbers only, so float32 attributes hold them exactly. */
const generator = (r: () => number) => {
  const pick = <A>(xs: ReadonlyArray<A>): A => xs[Math.floor(r() * xs.length)]!
  const n = () => Math.round((r() * 16 - 8) * 4) / 4
  const f = things.fields
  type E<A> = Expr.Expr<A, any>
  const num = (d: number): E<number> => {
    const leaf = () => pick<() => E<number>>([() => Expr.lit(n()), () => f.a, () => f.b, () => Expr.zoom, () => Expr.state(level)])()
    if (d <= 0) return leaf()
    const k = d - 1
    return pick<() => E<number>>([
      leaf,
      () => Expr.add(num(k), num(k)),
      () => Expr.sub(num(k), num(k)),
      () => Expr.mul(num(k), num(k)),
      () => Expr.div(num(k), 4),
      () => Expr.min(num(k), num(k)),
      () => Expr.max(num(k), num(k)),
      () => Expr.sqrt(Expr.max(num(k), 0)),
      () => Expr.interpolate(Expr.zoom, [[8, num(k)], [12, num(k)], [16, num(k)]]),
      () => Expr.interpolate(f.a, [[-2, num(k)], [3, num(k)]]),
      () => Expr.step(num(k), num(k), [[0, num(k)], [2.5, num(k)]]),
      () => Expr.matchOr(str(), { x: num(k), y: num(k) }, num(k)),
      () => Expr.match(Expr.status(things, Pick), { Off: num(k), Hover: num(k), On: num(k) }),
      () => Expr.when(bool(k), num(k), num(k))
    ])()
  }
  const str = (): E<string> =>
    pick<() => E<string>>([() => f.s, () => Expr.lit(pick(strings)), () => Expr.state(tag) as E<string>, () => Expr.status(things, Pick)])()
  const bool = (d: number): E<boolean> => {
    const k = Math.max(0, d - 1)
    return pick<() => E<boolean>>([
      () => Expr.gt(num(k), num(k)),
      () => Expr.lt(num(k), num(k)),
      () => Expr.eq(str(), str()),
      () => Expr.neq(str(), Expr.lit(pick(strings))),
      () => Expr.eq(num(k), num(k)),
      () => Expr.isNull(Expr.state(tag)),
      () => Expr.not(bool(k - 1)),
      () => Expr.all(bool(k - 1), bool(k - 1)),
      () => Expr.any(bool(k - 1), bool(k - 1), bool(k - 1))
    ])()
  }
  const color = (d: number): E<Expr.Color> => {
    const k = d - 1
    const leaf = () =>
      pick<() => E<Expr.Color>>([
        () => Expr.lit(pick(["#ff0000", "#00ff0080", "rgba(10, 20, 30, 0.5)"] as const)),
        () => Expr.theme(pick(["ink", "accent", "warning", "paper"] as const)),
        () => Expr.darken(Expr.theme("accent"), 0.25),
        () => Expr.alpha(Expr.theme("ink"), 0.5)
      ])()
    if (d <= 0) return leaf()
    return pick<() => E<Expr.Color>>([
      leaf,
      () => Expr.when(bool(k), color(k), color(k)),
      () => Expr.matchOr(str(), { x: color(k), z: color(k) }, color(k)),
      () => Expr.step(num(k), color(k), [[1, color(k)]]),
      () => Expr.match(Expr.status(things, Pick), { Off: color(k), Hover: color(k), On: color(k) })
    ])()
  }
  const feature = () => ({ id: "t", a: n(), b: n(), s: pick([...strings, "w"]) })
  const env = (): Env => ({
    zoom: Math.round(r() * 20 * 8) / 8,
    state: { level: n(), tag: pick([null, "x", "y", "q"]) },
    status: { pick: pick(Pick.tags) },
    palette: pick(palettes)
  })
  return { num, bool, color, feature, env }
}

// ── tests ─────────────────────────────────────────────────────────────────────

describe("gpu target: where each layer goes", () => {
  it("draws the circle layer as a custom layer and keeps the background in MapLibre", () => {
    const c = gpu(style)
    expect(c.report.gpu?.layers.map((d) => [d.id, d.renderer])).toEqual([["paper", "maplibre"], ["stop-dots", "gpu"]])
    expect(c.spec.layers.map((l) => l.id)).toEqual(["paper"])
    expect(Object.keys(c.spec.sources)).toEqual([]) // stops are drawn by the shader only
    expect(c.gpu?.layers[0]?.beforeId).toBeUndefined()
    expect(c.states.has("selectedRoute")).toBe(true)
    expect(c.visibility.has("stop-dots")).toBe(true)
    expect(c.report.target.lowerings[0]?.capability).toBe("gpu")
  })

  it("binds each tier at its rate", () => {
    const plan = gpu(style).gpu!.layers[0]!
    const rates = (prop: string) => new Set(plan.bindings.filter((b) => b.property === prop).map((b) => b.rate))
    expect(rates("radius")).toEqual(new Set(["zoom uniform", "attribute", "constant"]))
    expect(rates("color")).toEqual(new Set(["status texel", "attribute", "theme uniform"]))
    expect(rates("visibleWhen")).toEqual(new Set(["state uniform", "attribute", "constant"])) // the constant: null, in isNull
    // darken(theme(accent)) is one uniform: colour maths runs on the CPU per theme
    expect(plan.theme.some((t) => t.label === "darken(theme(accent), 0.3)")).toBe(true)
    // the stop's mode picks one of three theme colours: an index attribute and a table
    expect(plan.attributes.some((a) => a.label.includes("index into 3 colours"))).toBe(true)
    expect(plan.shaders.instanced.vertex).toContain("in float a_corner; // per vertex, location 0")
    expect(plan.shaders.plain.vertex).toContain("gl_VertexID % 4")
  })

  it("places a gpu layer below the next MapLibre layer", () => {
    const labels = Layer.symbol("labels", stops, (s) => ({ text: s.name }))
    const c = gpu(Style.concat(style, Style.make(labels)))
    expect(c.gpu?.layers[0]?.beforeId).toBe("labels")
    expect(c.report.gpu?.layers.find((d) => d.id === "labels")?.reason).toContain("symbol layers stay in MapLibre")
    expect(Object.keys(c.spec.sources)).toEqual(["stops"])
    expect(c.gpu?.maplibreFields?.stops).toEqual(["name"])
  })

  it("keeps an unsupported layer in MapLibre and says why; strict makes it an error", () => {
    const named = Layer.circle("named", stops, (s) => ({
      radius: Expr.when(Expr.eq(Expr.concat(s.route, Expr.state(selectedRoute)), "R1R1"), 4, 2)
    }))
    const c = gpu(Style.make(named))
    expect(c.report.gpu?.layers[0]).toMatchObject({ renderer: "maplibre" })
    expect(c.report.gpu?.layers[0]?.reason).toContain(`"concat"`)
    expect(c.spec.layers.map((l) => l.id)).toEqual(["named"])
    expect(() => gpu(Style.make(named), { strict: true })).toThrow(/strict/)
  })

  it("concat that reads only feature data is fine: it runs once per feature on the CPU", () => {
    const named = Layer.circle("named", stops, (s) => ({
      radius: Expr.when(Expr.eq(Expr.concat(s.route, "-", s.mode), "R1-bus"), 4, 2)
    }))
    expect(gpu(Style.make(named)).report.gpu?.layers[0]?.renderer).toBe("gpu")
  })

  it("lines need round joins; other caps are fine", () => {
    const Route = Schema.Struct({ id: Schema.String })
    const routes = Source.geojson("routes", { schema: Route, geometry: "LineString", idField: "id" })
    const miter = Layer.line("miter", routes, () => ({ width: 2 }))
    const round = Layer.line("round", routes, () => ({ width: 2, join: "round", cap: "butt" }))
    const dashed = Layer.line("dashed", routes, () => ({ width: 2, join: "round", dasharray: [2, 1] }))
    const c = gpu(Style.make(miter, round, dashed))
    expect(c.report.gpu?.layers.map((d) => d.renderer)).toEqual(["maplibre", "gpu", "maplibre"])
    expect(c.report.gpu?.layers[0]?.reason).toContain("miter")
    expect(c.gpu?.layers[0]?.cap).toBe("butt")
    expect(c.gpu?.layers[0]?.beforeId).toBe("dashed")
  })
})

describe("gpu target: the shader's logic matches Evaluate", () => {
  it("the fixture's stop layer, over random features, zooms, states, statuses and themes", () => {
    const plan = gpu(style).gpu!.layers[0]!
    const layer = style.layers[1] as Layer.Layer
    const r = rng(7)
    const modes = ["bus", "metro", "microbus"]
    for (let i = 0; i < 400; i++) {
      const properties = { id: `S${i}`, name: "n", route: `R${1 + Math.floor(r() * 3)}`, riders: Math.round(r() * 300), capacity: 200, mode: modes[i % 3]! }
      const env: Env = {
        zoom: Math.round(r() * 20 * 8) / 8,
        state: { selectedRoute: [null, "R1", "R2"][i % 3] },
        status: { status: ["Idle", "Hovered", "Selected"][Math.floor(r() * 3)]! },
        palette: palettes[i % 2]!
      }
      const run = shaderSide(plan, properties, env)!
      for (const [key, spec] of Object.entries(Gpu.Lower.properties.circle)) {
        const n = layer.paint[key]
        if (!n) continue
        expect(close(run(plan.props[key]!), reference(n, spec.ty, properties, env)), `${key} #${i}`).toBe(true)
      }
      expect(run(plan.visible)).toBe(reference(layer.visibleWhen!, "bool", properties, env))
    }
  })

  for (const [kind, ty] of [["num", "num"], ["bool", "bool"], ["color", "color"]] as const) {
    it(`random ${kind} expressions (300 expressions × 20 environments)`, () => {
      const r = rng(kind.length * 101 + 3)
      const g = generator(r)
      let checked = 0
      for (let e = 0; e < 300; e++) {
        const expr = kind === "num" ? g.num(3) : kind === "bool" ? g.bool(3) : g.color(3)
        const layer = Layer.circle("probe", things, () =>
          kind === "num" ? { radius: expr as Expr.Expr<number, any> } : kind === "color" ? { color: expr as Expr.Expr<Expr.Color, any> } : { visibleWhen: expr as Expr.Expr<boolean, any> })
        const c = gpu(Style.make(layer))
        const plan = c.gpu!.layers[0]
        expect(plan, `#${e} fell back: ${c.report.gpu?.layers[0]?.reason}`).toBeDefined()
        const key = kind === "num" ? "circle-radius" : kind === "color" ? "circle-color" : undefined
        for (let k = 0; k < 20; k++) {
          const properties = g.feature()
          const env = g.env()
          const run = shaderSide(plan!, properties, env)
          const want = reference(expr.node, ty, properties, env)
          if (!run) {
            // a feature-only visibleWhen is applied at upload: dropped means false
            expect(want, `#${e}`).toBe(false)
            continue
          }
          const got = run(key ? plan!.props[key]! : plan!.visible)
          if (!close(got, want)) throw new Error(`#${e}.${k}: ${JSON.stringify({ got, want, properties, env: { ...env, palette: env.palette === light ? "light" : "dark" } })}\n${plan!.shaders.plain.vertex.split("void main")[1]}`)
          checked++
        }
      }
      expect(checked).toBeGreaterThan(3000)
    })
  }

  it("the per-feature closures agree with Evaluate", () => {
    const r = rng(11)
    const g = generator(r)
    for (let e = 0; e < 200; e++) {
      const expr = Expr.add(things.fields.a, Expr.mul(things.fields.b, Expr.matchOr(things.fields.s, { x: 2, y: 3 }, 4)))
      const f = Gpu.Closure.compile(expr.node)
      const p = g.feature()
      expect(f(p)).toBe(Evaluate.node(expr.node, { properties: p }))
    }
  })
})

describe("gpu target: Runtime routes to custom layers", () => {
  const fakeMap = (spec: Parameters<typeof Recorder.make>[0]) => {
    const rec = Recorder.make(spec)
    const layers: Array<{ id: string; before: string | undefined }> = []
    let repaints = 0
    const map = Object.assign(rec, {
      addLayer: (l: { id: string }, before?: string) => void layers.push({ id: l.id, before }),
      removeLayer: (id: string) => void layers.splice(layers.findIndex((l) => l.id === id), 1),
      moveLayer: () => {},
      getLayer: (id: string) => layers.find((l) => l.id === id) ?? rec.style.layers.find((l) => l.id === id),
      triggerRepaint: () => void repaints++,
      once: () => {}
    })
    return { map, rec, layers, repaints: () => repaints }
  }
  const feature = (id: string, route: string) => ({
    geometry: { type: "Point" as const, coordinates: [31.2, 30] as const },
    properties: { id, name: id, route, riders: 50, capacity: 100, mode: "bus" as const }
  })

  it("setState, setStatus and setData on a gpu-only source make no MapLibre calls", () => {
    const compiled = gpu(style)
    const { map, rec, layers, repaints } = fakeMap(compiled.spec)
    const live = Runtime.attach(map, compiled)
    expect(layers).toEqual([{ id: "stop-dots", before: undefined }])
    live.setDataUnchecked(stops, [feature("S1", "R1"), feature("S2", "R2")])
    live.setState(selectedRoute, "R2")
    live.setStatus(stops, "S2", StopStatus.Hovered)
    expect(rec.take()).toEqual([])
    expect(repaints()).toBeGreaterThanOrEqual(3)
    const view = live.gpu!.layers()[0]!
    expect(view.columns?.features).toBe(2)
    // hidden by the route filter: no extent, so picking skips it
    expect(view.extent(0, 14)).toBeUndefined()
    expect(view.extent(1, 14)).toBeGreaterThan(0)
    expect(live.isVisible("stop-dots", feature("S1", "R1").properties)).toBe(false)
  })

  it("a theme switch is uniforms: no MapLibre data calls, no re-upload", () => {
    const compiled = gpu(style)
    const { map, rec } = fakeMap(compiled.spec)
    const live = Runtime.attach(map, compiled)
    live.setDataUnchecked(stops, [feature("S1", "R1")])
    const version = live.gpu!.layers()[0]!.version
    rec.take()
    live.restyle(Compile.compileSync(style, dark, { target: Target.gpu() }))
    const ops = rec.take()
    expect(ops.map((o) => o.op)).toEqual(["setPaintProperty"]) // the background only
    expect(live.gpu!.layers()[0]!.version).toBe(version)
  })

  it("changing a feature-tier subtree re-encodes the columns", () => {
    const compiled = gpu(style)
    const { map } = fakeMap(compiled.spec)
    const live = Runtime.attach(map, compiled)
    live.setDataUnchecked(stops, [feature("S1", "R1")])
    const version = live.gpu!.layers()[0]!.version
    const bigger = Style.mapProperty(style, "circle", "radius", Expr.scale(2))
    live.restyle(Compile.compileSync(bigger, light, { target: Target.gpu() }))
    expect(live.gpu!.layers()[0]!.version).toBe(version) // the scale is a constant in the shader
    const other = Style.mapLayers(style, (l) =>
      l.type === "circle" ? { ...l, paint: { ...l.paint, "circle-radius": Expr.mul(stops.fields.riders, 2).node } } : l)
    live.restyle(Compile.compileSync(other, light, { target: Target.gpu() }))
    expect(live.gpu!.layers()[0]!.version).toBe(version + 1)
  })

  it("the web and native targets are untouched", () => {
    const web = Compile.compileSync(style, light)
    expect(web.gpu).toBeUndefined()
    const rec = Recorder.make(web.spec)
    const live = Runtime.attach(rec, web)
    live.setState(selectedRoute, "R1")
    expect(rec.take().map((o) => o.op)).toEqual(["setGlobalStateProperty"])
    expect(live.gpu).toBeUndefined()
  })
})
