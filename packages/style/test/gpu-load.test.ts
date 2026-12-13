// The gpu target's load path: MapLibre gets a source's data only when one of
// its layers can draw it, and column builds in a worker equal the main-thread
// build byte for byte.
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { Compile, Derivation, Expr, Gpu, Layer, Recorder, Runtime, Source, Style, Target } from "../src/index.ts"
import { light, selectedRoute, StopStatus, stops, style } from "./fixture.ts"

// ── a map that records MapLibre calls, draws nothing, and has a camera ─────────

const fakeMap = (spec: Parameters<typeof Recorder.make>[0], zoom: number, camera = true) => {
  const rec = Recorder.make(spec, zoom)
  const layers: Array<string> = []
  const zoomListeners = new Set<() => void>()
  const gpuMethods = {
    addLayer: (l: { id: string }) => void layers.push(l.id),
    removeLayer: (id: string) => void layers.splice(layers.indexOf(id), 1),
    moveLayer: () => {},
    getLayer: (id: string) => (layers.includes(id) ? { id } : rec.style.layers.find((l) => l.id === id)),
    triggerRepaint: () => {},
    once: () => {}
  }
  const cameraMethods = {
    on: (_: "zoom", f: () => void) => void zoomListeners.add(f),
    off: (_: "zoom", f: () => void) => void zoomListeners.delete(f)
  }
  const map = Object.assign(rec, gpuMethods, camera ? cameraMethods : {})
  const zoomTo = (z: number) => {
    rec.zoom = z
    for (const f of [...zoomListeners]) f()
  }
  return { map, rec, zoomTo, listeners: () => zoomListeners.size }
}

const labelled = Style.concat(
  style,
  Style.make(Layer.symbol("stop-labels", stops, (stop) => ({ text: stop.name, font: ["Open Sans Semibold"], minzoom: 14 })))
)
const feature = (i: number) => ({
  geometry: { type: "Point" as const, coordinates: [31 + i / 1000, 30] as const },
  properties: { id: `S${i}`, name: `Stop ${i}`, route: `R${i % 3}`, riders: i % 120, capacity: 100, mode: "bus" as const }
})
const features = (n: number) => Array.from({ length: n }, (_, i) => feature(i))
const dataOps = (rec: Recorder.Recorder) => rec.take().filter((o) => o.op === "setData")

describe("gpu target: MapLibre gets data only when one of its layers can draw it", () => {
  const compiled = Compile.compileSync(labelled, light, { target: Target.gpu() })

  it("the compiler knows each MapLibre source's zoom range", () => {
    expect(compiled.gpu!.maplibreZoom).toEqual({ stops: [14, 24] })
    expect(compiled.gpu!.maplibreFields!["stops"]).toEqual(["name"])
  })

  it("a label layer gets its data exactly when its zoom range is entered, and not before", () => {
    const { map, rec, zoomTo, listeners } = fakeMap(compiled.spec, 12)
    const live = Runtime.attach(map, compiled)
    live.setDataUnchecked(stops, features(5))
    expect(dataOps(rec)).toEqual([])
    expect(live.gpu!.layers()[0]!.columns?.features).toBe(5) // the gpu layer has it already
    expect(live.gpu!.maplibre.waiting).toEqual(["stops"])
    zoomTo(13)
    zoomTo(13.999)
    expect(dataOps(rec)).toEqual([])
    zoomTo(14)
    expect(dataOps(rec)).toEqual([{ op: "setData", source: "stops", features: 5 }])
    // only what the labels read, plus the id
    expect(Object.keys(rec.data.get("stops")!.features[0]!.properties).sort()).toEqual(["id", "name"])
    expect(live.gpu!.maplibre.waiting).toEqual([])
    expect(live.gpu!.maplibre.handoffs).toMatchObject([{ source: "stops", features: 5, zoom: 14, deferred: true }])
    expect(listeners()).toBe(0) // nothing left to wait for
    // inside the range: straight through
    live.setDataUnchecked(stops, features(7))
    expect(dataOps(rec)).toEqual([{ op: "setData", source: "stops", features: 7 }])
    // out of it again: held until the next time the labels can draw
    zoomTo(11)
    live.setDataUnchecked(stops, features(3))
    zoomTo(15)
    expect(dataOps(rec)).toEqual([{ op: "setData", source: "stops", features: 3 }])
  })

  it("only the latest data is handed over, once", () => {
    const { map, rec, zoomTo } = fakeMap(compiled.spec, 12)
    const live = Runtime.attach(map, compiled)
    live.setDataUnchecked(stops, features(5))
    live.setDataUnchecked(stops, features(9))
    zoomTo(14.5)
    zoomTo(16)
    expect(dataOps(rec)).toEqual([{ op: "setData", source: "stops", features: 9 }])
  })

  it("statuses still reach MapLibre's feature state while the data waits", () => {
    const { map, rec } = fakeMap(compiled.spec, 12)
    const live = Runtime.attach(map, compiled)
    live.setDataUnchecked(stops, features(2))
    live.setStatus(stops, "S1", StopStatus.Selected)
    expect(rec.take()).toEqual([{ op: "setFeatureState", source: "stops", id: "S1", state: { status: "Selected" } }])
  })

  it("a restyle that widens the range hands the data over at once", () => {
    const { map, rec } = fakeMap(compiled.spec, 12)
    const live = Runtime.attach(map, compiled)
    live.setDataUnchecked(stops, features(4))
    const earlier = Style.concat(
      style,
      Style.make(Layer.symbol("stop-labels", stops, (stop) => ({ text: stop.name, font: ["Open Sans Semibold"], minzoom: 10 })))
    )
    live.restyle(Compile.compileSync(earlier, light, { target: Target.gpu() }))
    expect(dataOps(rec)).toEqual([{ op: "setData", source: "stops", features: 4 }])
  })

  it("without camera events, or with deferral off, the data goes at once", () => {
    for (const [camera, options] of [[false, {}], [true, { deferMaplibreData: false }]] as const) {
      const { map, rec } = fakeMap(compiled.spec, 12, camera)
      const live = Runtime.attach(map, compiled, options)
      live.setDataUnchecked(stops, features(2))
      expect(dataOps(rec)).toEqual([{ op: "setData", source: "stops", features: 2 }])
    }
  })

  it("the web target is unchanged: data at once, whatever the zoom", () => {
    const web = Compile.compileSync(labelled, light)
    const { map, rec } = fakeMap(web.spec, 3)
    const live = Runtime.attach(map, web)
    live.setDataUnchecked(stops, features(2))
    expect(dataOps(rec)).toEqual([{ op: "setData", source: "stops", features: 2 }])
    expect(live.gpu).toBeUndefined()
  })
})

// ── worker builds ─────────────────────────────────────────────────────────────

const Thing = Schema.Struct({
  id: Schema.Union([Schema.String, Schema.Number]),
  a: Schema.NullOr(Schema.Number),
  b: Schema.Number,
  s: Schema.NullOr(Schema.String),
  tags: Schema.Unknown
})
const things = Source.geojson("wthings", { schema: Thing, geometry: "Point", idField: "id" })
const wlines = Source.geojson("wlines", { schema: Thing, geometry: "LineString", idField: "id" })
const ratio = Derivation.named(things, "ratio", {
  input: Schema.Struct({ a: Schema.NullOr(Schema.Number), b: Schema.Number }),
  output: Schema.Number,
  fn: (p) => (p.a ?? 0) / (p.b || 1)
})
const lineRatio = Derivation.named(wlines, "ratio", {
  input: Schema.Struct({ a: Schema.NullOr(Schema.Number), b: Schema.Number }),
  output: Schema.Number,
  fn: (p) => (p.a ?? 0) * 2 + p.b
})
const workerStyle = Style.make(
  Layer.circle("w-dots", things, (t) => ({
    radius: Expr.add(Expr.clamp(ratio, 0, 4), Expr.interpolate(Expr.zoom, [[10, 1], [16, 4]])),
    color: Expr.matchOr(t.s as Expr.Expr<string, "feature:wthings">, { x: "#ff0000", y: Expr.theme("accent") }, Expr.theme("ink")),
    strokeWidth: Expr.when(Expr.gt(t.b, 3), 2, 0.5),
    visibleWhen: Expr.all(Expr.gt(t.b, -5), Expr.any(Expr.isNull(Expr.state(selectedRoute)), Expr.eq(t.s, Expr.state(selectedRoute))))
  })),
  Layer.line("w-lines", wlines, (t) => ({
    color: Expr.when(Expr.gt(lineRatio, 3), Expr.theme("warning"), "#00ff00"),
    width: Expr.add(t.b, 1),
    cap: "round",
    join: "round"
  }))
)

const rng = (seed: number) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
const randomRows = (seed: number, n: number, kind: "Point" | "LineString") => {
  const r = rng(seed)
  return Array.from({ length: n }, (_, i): Gpu.Columns.Row => {
    const geometry = r() < 0.05
      ? { type: "Polygon" as const, coordinates: [] }
      : kind === "Point"
      ? { type: "Point" as const, coordinates: [31 + r(), 30 + r()] as const }
      : { type: "LineString" as const, coordinates: Array.from({ length: Math.floor(r() * 5) }, () => [31 + r(), 30 + r()] as const) }
    const properties: Record<string, unknown> = {
      id: r() < 0.5 ? `f${i}` : i,
      b: Math.round(r() * 160 - 80) / 8,
      tags: r() < 0.5 ? { deep: [i] } : null
    }
    const roll = r()
    if (roll < 0.1) properties.a = null
    else if (roll > 0.2) properties.a = r() * 10
    const s = r()
    properties.s = s < 0.1 ? null : s < 0.2 ? undefined : ["x", "y", "z", "café", "", `u${i % 7}`][Math.floor(r() * 6)]
    if (properties.s === undefined) delete properties.s
    return { geometry, properties }
  })
}

const bytes = (a: ArrayBufferView) => Buffer.from(a.buffer, a.byteOffset, a.byteLength)
const expectSameColumns = (got: Gpu.Columns.Columns, want: Gpu.Columns.Columns) => {
  expect(got.features).toBe(want.features)
  expect(got.count).toBe(want.count)
  expect(got.origin).toEqual(want.origin)
  expect([...got.vertex.keys()]).toEqual([...want.vertex.keys()])
  for (const [k, v] of want.vertex) {
    expect(got.vertex.get(k)!.size).toBe(v.size)
    expect(bytes(got.vertex.get(k)!.data).equals(bytes(v.data))).toBe(true)
  }
  expect(got.attrs.length).toBe(want.attrs.length)
  want.attrs.forEach((a, i) => expect(bytes(got.attrs[i]!).equals(bytes(a))).toBe(true))
  expect(bytes(got.points).equals(bytes(want.points))).toBe(true)
  expect(bytes(got.featureOf).equals(bytes(want.featureOf))).toBe(true)
  expect(got.ids).toEqual(want.ids)
  expect([...got.index]).toEqual([...want.index])
  expect(got.rows.length).toBe(want.rows.length)
  got.rows.forEach((r, i) => expect(r).toBe(want.rows[i])) // the host's own feature objects
}

/** A worker in this thread: every message structured-cloned (transfers honoured), replies async. */
const inThread = () => {
  const toMain: Array<(e: { data: unknown }) => void> = []
  let toWorker: ((e: { data: unknown }) => void) | undefined
  const send = (m: unknown, transfer: Array<Transferable>, to: (e: { data: unknown }) => void) => {
    const data = structuredClone(m, { transfer })
    setTimeout(() => to({ data }), 0)
  }
  Gpu.Worker.serve({
    addEventListener: (_type, f) => void (toWorker = f),
    postMessage: (m, transfer) => send(m, transfer, (e) => toMain.forEach((f) => f(e)))
  })
  const worker = {
    requests: 0,
    postMessage: (m: unknown, transfer: Array<Transferable>) => {
      worker.requests++
      send(m, transfer, toWorker!)
    },
    addEventListener: (type: string, f: (e: any) => void) => void (type === "message" && toMain.push(f)),
    terminate: () => {}
  }
  return worker
}

describe("gpu target: column builds in a worker", () => {
  const compiled = Compile.compileSync(workerStyle, light, { target: Target.gpu() })
  const [dots, lines] = compiled.gpu!.layers

  it("every expression of the plan crosses: named derivations by name", () => {
    const w = Gpu.Worker.toWire(dots!)
    expect("plan" in w && w.plan.fields).toEqual(["a", "b", "id", "s"])
    expect(JSON.stringify(w)).toContain('"name":"wthings.ratio"')
  })

  it("a Source.derive closure can't cross, and says so", () => {
    const fixture = Compile.compileSync(style, light, { target: Target.gpu() })
    const w = Gpu.Worker.toWire(fixture.gpu!.layers[0]!)
    expect("reason" in w && w.reason).toMatch(/stops\.load" is a host closure.*Derivation\.named/)
  })

  it("worker output equals the main-thread build, byte for byte (circles and lines, random data)", async () => {
    for (const [plan, kind] of [[dots!, "Point"], [lines!, "LineString"]] as const) {
      for (const seed of [1, 7, 42]) {
        const rows = randomRows(seed, 600, kind)
        // the host's dictionary may already hold state strings: both sides start from it
        const start = new Gpu.Encode.Dictionary(plan.dictionary)
        start.code("u3")
        const main = start.clone()
        const want = Gpu.Columns.build(plan, main, rows)
        const wire = Gpu.Worker.toWire(plan)
        if (!("plan" in wire)) throw new Error(wire.reason)
        const built = await Gpu.Worker.client(inThread()).build(wire.plan, start.clone(), rows)
        expectSameColumns(built.columns, want)
        expect([...built.dictionary.codes]).toEqual([...main.codes])
      }
    }
  })

  it("an unregistered derivation fails in the worker, and the host builds on the main thread", async () => {
    const wire = Gpu.Worker.toWire(dots!)
    if (!("plan" in wire)) throw new Error(wire.reason)
    const renamed = JSON.parse(JSON.stringify(wire.plan).replace("wthings.ratio", "wthings.nope"))
    const { response } = Gpu.Worker.handle({ id: 1, plan: renamed, dictionary: [], packed: Gpu.Worker.pack(renamed.fields, randomRows(3, 5, "Point")) })
    expect(response.ok).toBe(false)
    expect(!response.ok && response.error).toMatch(/no derivation named "wthings.nope" is registered in the column worker/)
  })

  it("through Runtime: columns arrive after settled(), stale replies are dropped, picking sees the result", async () => {
    const worker = inThread()
    const { map } = fakeMap(compiled.spec, 12)
    const live = Runtime.attach(map, compiled, { columns: Gpu.Worker.client(worker), workerMinFeatures: 10 })
    const first = randomRows(5, 300, "Point")
    const second = randomRows(6, 400, "Point")
    live.setDataUnchecked(things, first as any)
    live.setDataUnchecked(things, second as any)
    live.setState(selectedRoute, "x") // a state string encoded before the reply: re-encoded with the reply's dictionary
    expect(live.gpu!.layers()[0]!.columns).toBeUndefined()
    await live.gpu!.settled()
    expect(worker.requests).toBe(2)
    const view = live.gpu!.layers()[0]!
    const want = Gpu.Columns.build(dots!, new Gpu.Encode.Dictionary(dots!.dictionary), second)
    expectSameColumns(view.columns!, want)
    expect(view.version).toBe(1) // the first reply was dropped
    const upload = live.gpu!.stats.uploads.find((u) => u.layer === "w-dots")!
    expect(upload).toMatchObject({ where: "worker", features: want.features })
    expect(upload.workerMs).toBeGreaterThanOrEqual(0)
    // small sources stay on the main thread, and say why
    live.setDataUnchecked(wlines, randomRows(8, 5, "LineString") as any)
    expect(live.gpu!.stats.uploads.find((u) => u.layer === "w-lines")).toMatchObject({ where: "main", reason: "under 10 features" })
    // the extent (picking) reads the state uniform: "x" must mean the same code as in the attributes
    const sx = view.columns!.rows.findIndex((r) => (r.properties as { s?: unknown }).s === "x")
    const sy = view.columns!.rows.findIndex((r) => (r.properties as { s?: unknown }).s === "y")
    expect(view.extent(view.columns!.featureOf.indexOf(sx), 14)).toBeGreaterThan(0)
    expect(view.extent(view.columns!.featureOf.indexOf(sy), 14)).toBeUndefined()
  })
})
