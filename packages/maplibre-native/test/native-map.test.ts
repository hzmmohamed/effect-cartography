import { Compile, Expr, Layer, Recorder, Runtime, Source, State, Status, Style, Target, type Theme } from "@stagemap/style"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { commands, NativeMap } from "../src/index.ts"

const stops = Source.geojson("stops", {
  schema: Schema.Struct({ id: Schema.String, route: Schema.String }),
  geometry: "Point",
  idField: "id"
})
const StopStatus = Status.define("status", ["Idle", "Hovered"])
const route = State.key("route", Schema.NullOr(Schema.String), null)
const palette = { accent: "#d9480f", ink: "#1d2430" } as unknown as Theme.Palette

const style = Style.make(Layer.circle("dots", stops, (s) => ({
  radius: Expr.interpolate(Expr.zoom, [[10, 2], [16, 8]]),
  color: Expr.match(Expr.status(stops, StopStatus), { Idle: Expr.theme("ink"), Hovered: Expr.theme("accent") }),
  visibleWhen: Expr.any(Expr.isNull(Expr.state(route)), Expr.eq(s.route, Expr.state(route)))
})))

const tick = () => new Promise<void>((r) => queueMicrotask(r))
const point = { type: "Point" as const, coordinates: [31, 30] as const }

/** A stand-in for the `ref` of a mounted `<GeoJSONSource>`: records setFeatureState. */
const fakeSource = () => {
  const calls: Array<unknown> = []
  return {
    calls,
    ref: { setFeatureState: async (f: { id: string | number }, s: object) => void calls.push([f.id, s]) } as never
  }
}

describe("NativeMap (maplibre-react-native adapter)", () => {
  const compiled = Compile.compileSync(style, palette, { target: Target.maplibreReactNative11 })

  it("turns one setState into one scene update with the lowered literals", async () => {
    const native = NativeMap.make(compiled.spec)
    const live = Runtime.attach(native, compiled)
    const scenes: Array<NativeMap.Scene> = []
    native.subscribe((s) => scenes.push(s))
    live.setState(route, "R2")
    await tick()
    expect(scenes).toHaveLength(1)
    const dots = scenes[0]!.layers.find((l) => l.id === "dots") as { paint: Record<string, unknown> }
    expect(dots.paint["circle-opacity"]).toEqual(["case", ["==", ["get", "route"], "R2"], 1, 0])
    expect(JSON.stringify(scenes[0]!.mapStyle)).not.toContain("global-state")
  })

  it("routes setStatus to GeoJSONSourceRef.setFeatureState, queueing until the source is bound", async () => {
    const native = NativeMap.make(compiled.spec)
    const live = Runtime.attach(native, compiled)
    live.setStatus(stops, "S1", StopStatus.Hovered)
    const src = fakeSource()
    native.bind({ source: (id) => (id === "stops" ? src.ref : undefined) })
    live.setStatus(stops, "S2", StopStatus.Hovered)
    expect(src.calls).toEqual([["S1", { status: "Hovered" }], ["S2", { status: "Hovered" }]])
  })

  it("puts runtime data in the scene with top-level ids", async () => {
    const native = NativeMap.make(compiled.spec)
    Runtime.attach(native, compiled).setDataUnchecked(stops, [{ geometry: point, properties: { id: "S9", route: "R1" } }])
    await tick()
    expect(native.scene.data[0]!.data.features[0]!.id).toBe("S9")
  })

  it("leaves the same style as the Recorder after the same calls (legacy target: overlays)", () => {
    const legacy = Compile.compileSync(style, palette, { target: Target.maplibreNativeLegacy })
    const native = NativeMap.make(legacy.spec)
    const rec = Recorder.make(legacy.spec)
    for (const map of [native, rec]) {
      const live = Runtime.attach(map, legacy)
      live.setState(route, "R1")
      live.setStatus(stops, "S3", StopStatus.Hovered)
    }
    const merged = legacy.spec.layers.map((l) => native.scene.layers.find((x) => x.id === l.id) ?? l)
    expect(merged).toEqual(rec.style.layers)
  })

  it("refuses global-state: a native target never emits it", () => {
    expect(() => NativeMap.make(compiled.spec).setGlobalStateProperty("route", "R1")).toThrow(/no setGlobalStateProperty/)
    expect(commands.filter((c) => c.kind === "gap").map((c) => c.call)).toEqual([
      "setGlobalStateProperty",
      "promoteId",
      "addProtocol (custom tile serving)"
    ])
  })
})
