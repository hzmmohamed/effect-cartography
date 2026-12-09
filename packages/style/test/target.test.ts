import {
  createExpression,
  featureFilter,
  latest,
  type StyleSpecification,
  validateStyleMin
} from "@maplibre/maplibre-gl-style-spec"
import v8 from "@maplibre/maplibre-gl-style-spec/src/reference/v8.json" with { type: "json" }
import { describe, expect, it } from "vitest"
import { Compile, Expr, Layer, Recorder, Runtime, Status, Style, Target } from "../src/index.ts"
import { light, selectedRoute, stops, StopStatus, style as fixture } from "./fixture.ts"

const Pinned = Status.define("pinned", ["No", "Yes"])

/** The fixture plus a layer that has a filter, two statuses, and state inside a zoom curve. */
const style = Style.concat(
  fixture,
  Style.make(Layer.circle("stop-rings", stops, (stop) => ({
    filter: Expr.gt(stop.riders, 500),
    radius: Expr.mul(
      Expr.interpolate(Expr.zoom, [[10, 3], [16, 10]]),
      Expr.when(Expr.eq(Expr.state(selectedRoute), "R1"), 2, 1)
    ),
    strokeWidth: Expr.match(Expr.status(stops, StopStatus), { Idle: 1, Hovered: 2, Selected: 4 }),
    strokeColor: Expr.match(Expr.status(stops, Pinned), { No: Expr.theme("muted"), Yes: Expr.theme("warning") }),
    visibleWhen: Expr.any(Expr.isNull(Expr.state(selectedRoute)), Expr.eq(stop.route, Expr.state(selectedRoute)))
  })))
)

const targets = {
  web: Target.maplibreGL(6),
  native: Target.maplibreNative({ android: "13.4", ios: "6.30" }),
  rn11: Target.maplibreReactNative11,
  legacy: Target.maplibreNativeLegacy
}
const strategies = ["paint", "filter"] as const

describe("Target", () => {
  it("derives capabilities from versions", () => {
    expect(targets.web.supports).toEqual({ "global-state": true, "feature-state": true, promoteId: true, addProtocol: true })
    expect(targets.native.supports).toEqual({ "global-state": false, "feature-state": true, promoteId: false, addProtocol: false })
    expect(targets.legacy.supports["feature-state"]).toBe(false)
    expect(Target.maplibreGL(5).supports["global-state"]).toBe(false) // global-state arrived in GL JS 5.6
    // the SDKs parse global-state from android 13.7.1 / ios 7.0.0, but the binding can't set it
    expect(Target.maplibreNative({ android: "13.7.1", ios: "7.0.0" }).supports["global-state"]).toBe(false)
    expect(Target.maplibreNative({ android: "13.7.1", ios: "7.0.0", globalStateSetter: true }).supports["global-state"]).toBe(true)
    expect(Target.maplibreNative({ android: "13.7.1", ios: "6.31", globalStateSetter: true }).supports["global-state"]).toBe(false)
  })

  it("keeps its version tables in line with the style-spec's sdk-support", () => {
    const ops = v8.expression_name.values as Record<string, { "sdk-support": Record<string, unknown> }>
    const sdk = (op: string) => ops[op]!["sdk-support"]["basic functionality"] as Record<string, string>
    for (const [op, row] of Object.entries(Target.operators)) expect(row, op).toEqual(sdk(op))
    expect(sdk("global-state")).toEqual(Target.support["global-state"].min)
    expect(v8.$root.state["sdk-support"]["basic functionality"]).toEqual(Target.support["global-state"].min)
    expect(sdk("feature-state").js).toBe(Target.support["feature-state"].min.js)
    expect(sdk("feature-state").android).toContain("maplibre-native/issues/1698")
  })
})

describe("compiling for a target", () => {
  for (const [name, target] of Object.entries(targets)) {
    for (const visibleWhen of strategies) {
      it(`${name} / ${visibleWhen}: valid style JSON, nothing the target lacks`, () => {
        const out = Compile.compileSync(style, light, { target, visibleWhen })
        expect(validateStyleMin(out.spec)).toEqual([])
        expect(out.report.target.unsupported).toEqual([])
        const json = JSON.stringify(out.spec)
        if (target.kind === "native") {
          expect(json).not.toContain("global-state")
          expect(out.spec.state).toBeUndefined()
          expect(json).not.toContain("promoteId")
        }
        if (!target.supports["feature-state"]) expect(json).not.toContain("feature-state")
      })
    }
  }

  it("leaves the web output exactly as before", () => {
    expect(Compile.compileSync(fixture, light, { target: targets.web })).toMatchObject({
      spec: Compile.compileSync(fixture, light).spec
    })
  })

  it("folds state into the spec, including inside zoom curves (hoisting still holds)", () => {
    const out = Compile.compileSync(style, light, { target: targets.native, state: { selectedRoute: "R1" } })
    const rings = out.spec.layers.find((l) => l.id === "stop-rings") as any
    expect(rings.paint["circle-radius"]).toEqual(["interpolate", ["linear"], ["zoom"], 10, 6, 16, 20])
    expect(rings.paint["circle-opacity"]).toEqual(["case", ["==", ["get", "route"], "R1"], 1, 0])
    const initial = Compile.compileSync(style, light, { target: targets.native })
    const dots = initial.spec.layers.find((l) => l.id === "stop-dots") as any
    expect(dots.paint["circle-opacity"]).toBe(1) // nothing selected: the per-feature case folds away
  })

  it("lists, per state key, exactly the properties setState re-emits", () => {
    const out = Compile.compileSync(style, light, { target: targets.native })
    expect(out.report.target.state).toEqual([{
      key: "selectedRoute",
      calls: [
        "setPaintProperty(stop-dots, circle-opacity)",
        "setPaintProperty(stop-dots, circle-stroke-opacity)",
        "setPaintProperty(stop-rings, circle-radius)",
        "setPaintProperty(stop-rings, circle-opacity)",
        "setPaintProperty(stop-rings, circle-stroke-opacity)"
      ]
    }])
    expect(out.report.target.lowerings.map((l) => l.capability)).toEqual(["global-state", "promoteId", "visibleWhen"])
    const web = Compile.compileSync(style, light)
    expect(web.report.target.lowerings).toEqual([])
    expect(web.report.target.state).toEqual([{ key: "selectedRoute", calls: ["setGlobalStateProperty(selectedRoute)"] }])
  })

  it("splits status readers into a base layer and overlays without feature-state", () => {
    const out = Compile.compileSync(style, light, { target: targets.legacy })
    const ids = out.spec.layers.map((l) => l.id)
    expect(ids).toEqual([
      "paper",
      "stop-dots",
      "stop-dots::Hovered",
      "stop-dots::Selected",
      "stop-rings",
      "stop-rings::Idle+Yes",
      "stop-rings::Hovered+No",
      "stop-rings::Hovered+Yes",
      "stop-rings::Selected+No",
      "stop-rings::Selected+Yes"
    ])
    const rings = out.spec.layers.find((l) => l.id === "stop-rings::Hovered+Yes") as any
    expect(rings.filter).toEqual(["all", [">", ["get", "riders"], 500], ["in", ["get", "id"], ["literal", []]]])
    expect(rings.paint["circle-stroke-width"]).toBe(2)
    expect(rings.paint["circle-stroke-color"]).toBe(light.warning)
  })
})

// ── the runtime, recorded ────────────────────────────────────────────────────

const features = (n: number, seed: number) => {
  const rand = rng(seed)
  return Array.from({ length: n }, (_, i) => ({
    geometry: { type: "Point" as const, coordinates: [31 + rand(), 30 + rand()] as const },
    properties: {
      id: `S${i}`,
      name: `Stop ${i}`,
      route: ["R1", "R2", "R3"][Math.floor(rand() * 3)]!,
      riders: Math.round(rand() * 1000),
      capacity: 100 + Math.round(rand() * 900),
      mode: (["bus", "metro", "microbus"] as const)[Math.floor(rand() * 3)]!
    }
  }))
}

const boot = (target: Target.Target, visibleWhen: "paint" | "filter" = "paint") => {
  const compiled = Compile.compileSync(style, light, { target, visibleWhen })
  const rec = Recorder.make(compiled.spec)
  const live = Runtime.attach(rec, compiled)
  return { compiled, rec, live }
}

describe("Runtime on each target", () => {
  it("setState: one setGlobalStateProperty on the web, the listed setPaintProperty calls on native", () => {
    const web = boot(targets.web)
    web.live.setState(selectedRoute, "R2")
    expect(web.rec.take()).toEqual([{ op: "setGlobalStateProperty", name: "selectedRoute", value: "R2" }])

    const native = boot(targets.native)
    native.live.setState(selectedRoute, "R2")
    const ops = native.rec.take()
    expect(ops.map((o) => o.op === "setPaintProperty" && `${o.layer}.${o.name}`)).toEqual([
      "stop-dots.circle-opacity",
      "stop-dots.circle-stroke-opacity",
      "stop-rings.circle-radius",
      "stop-rings.circle-opacity",
      "stop-rings.circle-stroke-opacity"
    ])
    expect(ops[0]).toMatchObject({ value: ["case", ["==", ["get", "route"], "R2"], 1, 0] })
    expect(ops[2]).toMatchObject({ value: ["interpolate", ["linear"], ["zoom"], 10, 3, 16, 10] })
  })

  it("setState with the filter form: setFilter with literals", () => {
    const native = boot(targets.native, "filter")
    native.live.setState(selectedRoute, "R3")
    expect(native.rec.take().map(Recorder.format)).toContain(`setFilter(stop-dots) ← ["==",["get","route"],"R3"]`)
  })

  it("setStatus: feature-state where supported, overlay filters where not", () => {
    const native = boot(targets.native)
    native.live.setStatus(stops, "S1", StopStatus.Hovered)
    expect(native.rec.take()).toEqual([{ op: "setFeatureState", source: "stops", id: "S1", state: { status: "Hovered" } }])

    const legacy = boot(targets.legacy)
    legacy.live.setStatus(stops, "S1", StopStatus.Hovered)
    expect(legacy.rec.take().map(Recorder.format)).toEqual([
      `setFilter(stop-dots) ← ["!",["in",["get","id"],["literal",["S1"]]]]`,
      `setFilter(stop-dots::Hovered) ← ["in",["get","id"],["literal",["S1"]]]`,
      `setFilter(stop-rings) ← ["all",[">",["get","riders"],500],["!",["in",["get","id"],["literal",["S1"]]]]]`,
      `setFilter(stop-rings::Hovered+No) ← ["all",[">",["get","riders"],500],["in",["get","id"],["literal",["S1"]]]]`
    ])
    legacy.live.setStatus(stops, "S1", StopStatus.Selected)
    expect(legacy.rec.take().map((o) => o.op === "setFilter" && o.layer)).toEqual([
      "stop-dots::Hovered",
      "stop-dots::Selected",
      "stop-rings::Hovered+No",
      "stop-rings::Selected+No"
    ])
  })

  it("setData on native puts the id field in the feature id (promoteId is web-only)", () => {
    const native = boot(targets.native)
    native.live.setDataUnchecked(stops, features(3, 1))
    expect(native.rec.data.get("stops")!.features.map((f) => f.id)).toEqual(["S0", "S1", "S2"])
    const web = boot(targets.web)
    web.live.setDataUnchecked(stops, features(1, 1))
    expect(web.rec.data.get("stops")!.features[0]!.id).toBeUndefined()
  })

  it("restyle re-applies state a lowered spec was compiled without", () => {
    const native = boot(targets.native)
    native.live.setState(selectedRoute, "R1")
    native.rec.take()
    native.live.restyle(Compile.compileSync(style, light, { target: targets.native }))
    const ops = native.rec.take()
    // same style: no property differs, so nothing but the 5 state re-applies
    expect(ops.some((o) => o.op === "setStyle")).toBe(false)
    expect(ops.filter((o) => o.op === "setPaintProperty")).toHaveLength(5)
  })
})

// ── equivalence ──────────────────────────────────────────────────────────────

const paintSpec = (latest as any).paint_circle as Record<string, any>
// per global-state object: MapLibre's expression keeps a reference to it
const caches = new WeakMap<object, Map<string, any>>()
const expression = (json: unknown, key: string, globalState: Record<string, unknown>) => {
  const cache = caches.get(globalState) ?? new Map<string, any>()
  caches.set(globalState, cache)
  const k = `${key}|${JSON.stringify(json)}`
  let e = cache.get(k)
  if (!e) {
    const r = createExpression(json, key, paintSpec[key], globalState)
    if (r.result !== "success") throw new Error(`${key}: ${JSON.stringify(r.value)}`)
    cache.set(k, (e = r.value))
  }
  return e
}

/**
 * What a style shows for one feature, per stagemap layer: hidden, or the
 * paint values of the one layer (base or overlay) that draws it. Evaluated
 * with MapLibre's own expression engine.
 */
const view = (rec: Recorder.Recorder, compiled: Compile.Compiled, f: Runtime.FeatureCollection["features"][number], zoom: number) => {
  const out: Record<string, unknown> = {}
  const featureState = rec.featureState.get(`stops/${String(f.properties.id)}`) ?? {}
  const feature = { type: 1, id: f.id, properties: f.properties, geometry: [] } as any
  const globals = { zoom } as any
  for (const base of ["stop-dots", "stop-rings"]) {
    const group = compiled.lowered.status.find((g) => g.layer === base)
    const ids = [base, ...(group ? group.overlays.values() : [])]
    const drawing = ids
      .map((id) => rec.style.layers.find((l) => l.id === id) as any)
      .filter((l) => !l.filter || featureFilter(l.filter, "filter", rec.globalState).filter(globals, feature))
    expect(drawing.length).toBeLessThanOrEqual(1)
    const l = drawing[0]
    out[base] = l === undefined ? "hidden" : Object.fromEntries(
      Object.entries(l.paint ?? {}).map(([k, v]) => {
        const value = expression(v, k, rec.globalState).evaluate(globals, feature, featureState)
        return [k, typeof value === "object" && value ? String(value) : value]
      })
    )
  }
  return out
}

describe("a lowered target shows what the web shows", () => {
  for (const visibleWhen of strategies) {
    it(`after random setState/setStatus sequences (visibleWhen: ${visibleWhen})`, () => {
      const rand = rng(visibleWhen === "paint" ? 11 : 13)
      const data = features(40, 5)
      const runs = Object.fromEntries(Object.entries(targets).map(([k, t]) => [k, boot(t, visibleWhen)]))
      for (const r of Object.values(runs)) r.live.setDataUnchecked(stops, data)
      let checked = 0
      for (let step = 0; step < 60; step++) {
        const roll = rand()
        const id = `S${Math.floor(rand() * 8)}` // few ids, so statuses pile up and move between overlays
        for (const r of Object.values(runs)) {
          if (roll < 0.3) r.live.setState(selectedRoute, [null, "R1", "R2", "R3"][Math.floor(roll * 13) % 4]!)
          else if (roll < 0.7) r.live.setStatus(stops, id, [StopStatus.Idle, StopStatus.Hovered, StopStatus.Selected][Math.floor(roll * 31) % 3]!)
          else r.live.setStatus(stops, id, [Pinned.No, Pinned.Yes][Math.floor(roll * 17) % 2]!)
        }
        const zoom = 9 + rand() * 9
        for (const f of runs.web!.rec.data.get("stops")!.features.slice(0, 12)) {
          const expected = view(runs.web!.rec, runs.web!.compiled, f, zoom)
          for (const k of ["native", "rn11", "legacy"]) {
            const r = runs[k]!
            const nf = r.rec.data.get("stops")!.features.find((x) => x.properties.id === f.properties.id)!
            expect(view(r.rec, r.compiled, nf, zoom), `${k} step ${step} ${f.properties.id}`).toEqual(expected)
            checked++
          }
        }
      }
      expect(checked).toBe(60 * 12 * 3)
    })
  }

  it("the recorded native style stays valid after the runtime's updates", () => {
    const legacy = boot(targets.legacy, "filter")
    legacy.live.setState(selectedRoute, "R2")
    legacy.live.setStatus(stops, "S1", StopStatus.Selected)
    legacy.live.setStatus(stops, "S2", Pinned.Yes)
    expect(validateStyleMin(legacy.rec.style as StyleSpecification)).toEqual([])
  })
})

function rng(seed: number) {
  let s = seed
  return () => ((s = (s * 16807) % 2147483647) / 2147483647)
}
