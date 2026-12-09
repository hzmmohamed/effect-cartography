/// <reference types="node" />
import { setTimeout as sleep } from "node:timers/promises"
import * as v8 from "node:v8"
import * as vm from "node:vm"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { Compile, Recorder, Runtime, Tape, Target, Theme, Validation } from "../src/index.ts"
import { light, selectedRoute, stops, StopStatus, style } from "./fixture.ts"

const dark = Theme.extend(light, { paper: "#10141a", ink: "#e6edf3", accent: "#ff922b" })
const rows = Array.from({ length: 40 }, (_, i) => ({
  geometry: { type: "Point" as const, coordinates: [31.2 + i / 1000, 30 + i / 2000] as const },
  properties: { id: `S${i}`, name: `stop ${i}`, route: `R${i % 4}`, riders: i * 10, capacity: 300, mode: (["bus", "metro", "microbus"] as const)[i % 3]! }
}))

const compile = (palette: Theme.Palette, target = Target.maplibreGL(6)) => Compile.compileSync(style, palette, { target })

/** A library for one target: styles are compiled on demand, by name. */
const libraryFor = (target: Target.Target) =>
  Tape.library({
    styles: (ref) => (ref === "light" ? compile(light, target) : ref === "dark" ? compile(dark, target) : undefined),
    statuses: [StopStatus],
    states: [selectedRoute],
    data: { "stops@v1": rows }
  })

/**
 * A recorded session: events arrive between ticks, as from a UI, and we keep
 * the log the recorder saw live, frame by frame.
 */
const recordSession = () => {
  const lib = libraryFor(Target.maplibreGL(6))
  const start = lib.style("light")!
  const rec = Recorder.make(start.spec)
  const live = Runtime.attach(rec, start)
  rec.take()
  const session = Tape.record(live, { library: lib, start: "light", camera: (c) => void (rec.zoom = c.zoom) })
  const seen: Array<Tape.FrameLog> = []
  const script: Record<number, (s: Tape.Session) => void> = {
    0: (s) => s.setDataUnchecked(stops, rows, "stops@v1"),
    5: (s) => {
      s.pointer("move", 100, 100)
      s.setStatus(stops, "S3", StopStatus.Hovered)
    },
    9: (s) => s.setStatus(stops, "S3", StopStatus.Selected),
    20: (s) => {
      s.setState(selectedRoute, "R1")
      s.camera({ lng: 31.21, lat: 30.01, zoom: 13 })
    },
    30: (s) => s.restyle(compile(dark), "dark"),
    40: (s) => s.setState(selectedRoute, null),
    41: (s) => s.setStatus(stops, "S3", StopStatus.Idle)
  }
  for (let f = 0; f < 60; f++) {
    script[f]?.(session) // arrives during frame f - 1, lands at the start of frame f
    const applied = session.tick()
    const ops = rec.take().map(Recorder.format)
    if (applied.events.length || ops.length) seen.push({ frame: applied.frame, input: applied.events.map(Tape.formatEvent), ops })
  }
  return { lib, tape: session.tape(), seen, rec }
}

/** A real forced GC, with or without `node --expose-gc`. */
const forceGc: () => void = (globalThis as { gc?: () => void }).gc ?? (() => {
  v8.setFlagsFromString("--expose-gc")
  return vm.runInNewContext("gc") as () => void
})()

describe("Tape: the value", () => {
  it("round-trips through its compact wire form", () => {
    const { tape } = recordSession()
    const text = Tape.encode(tape)
    expect(Tape.decode(text)).toEqual(tape)
    expect(JSON.parse(text).events[0]).toEqual([0, "load", "stops", "stops@v1", Tape.hashData(rows), 40])
    expect(text.length).toBeLessThan(800)
  })

  it("rejects what isn't a tape", () => {
    expect(() => Tape.decode({ tape: 1, hz: 60, frames: 2, start: "x", events: [[0, "teleport"]] })).toThrow()
    expect(() => Tape.decode({ tape: 1, hz: 60, frames: 9, start: "x", events: [[4, "pointer", "move", 1, 1], [2, "pointer", "up", 1, 1]] }))
      .toThrow(/sorted/)
    expect(() => Tape.decode({ tape: 1, hz: 60, frames: 3, start: "x", events: [[3, "pointer", "move", 1, 1]] })).toThrow(/outside/)
  })
})

describe("Tape: frames", () => {
  it("applies an event that arrives mid-frame at the next frame start, in arrival order", () => {
    const lib = libraryFor(Target.maplibreGL(6))
    const start = lib.style("light")!
    const rec = Recorder.make(start.spec)
    const session = Tape.record(Runtime.attach(rec, start), { library: lib, start: "light" })
    rec.take()
    session.tick() // frame 0
    session.setState(selectedRoute, "R2")
    session.setState(selectedRoute, "R3")
    expect(rec.take()).toEqual([]) // nothing reaches the map mid-frame
    const applied = session.tick()
    expect(applied.frame).toBe(1)
    expect(rec.take().map(Recorder.format)).toEqual([
      "setGlobalStateProperty(selectedRoute) ← \"R2\"",
      "setGlobalStateProperty(selectedRoute) ← \"R3\""
    ])
    expect(session.tape().events.map((e) => e.frame)).toEqual([1, 1])
  })

  it("checks data on the way in (load) and records it by reference", async () => {
    const lib = libraryFor(Target.maplibreGL(6))
    const start = lib.style("light")!
    const rec = Recorder.make(start.spec)
    const session = Tape.record(Runtime.attach(rec, start), { library: lib, start: "light" })
    await Effect.runPromise(session.load(stops, rows, "stops@v1"))
    const bad = await Effect.runPromise(Effect.flip(session.load(stops, [{ geometry: rows[0]!.geometry, properties: { id: 1 } }])))
    expect(bad).toBeInstanceOf(Validation.DataError)
    session.tick()
    expect(session.tape().events).toEqual([{ frame: 0, event: { _tag: "Load", source: "stops", ref: "stops@v1", hash: Tape.hashData(rows), features: 40 } }])
  })
})

describe("Tape: replay", () => {
  it("replays to the log the live session produced, byte for byte", () => {
    const { lib, tape, seen } = recordSession()
    const replayed = Tape.golden(Tape.decode(Tape.encode(tape)), lib)
    expect(JSON.stringify(replayed)).toBe(JSON.stringify(seen))
    expect(replayed.find((l) => l.frame === 20)!.ops).toEqual(["setGlobalStateProperty(selectedRoute) ← \"R1\""])
  })

  it("replays identically under injected delays, allocation churn and forced GC", async () => {
    const { lib, tape } = recordSession()
    const calm = Tape.formatGolden(Tape.golden(tape, lib))
    let seed = 7
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
    let gcs = 0
    const chaos = await Tape.goldenAsync(tape, libraryFor(Target.maplibreGL(6)), {
      between: async (f) => {
        if (f % 7 === 0) await sleep(Math.floor(random() * 4))
        const junk = Array.from({ length: 5000 }, (_, i) => ({ i, s: String(i * random()) }))
        void junk.length
        if (f % 10 === 0) {
          forceGc()
          gcs++
        }
      }
    })
    expect(gcs).toBe(6)
    expect(Tape.formatGolden(chaos)).toBe(calm)
  })

  it("refuses data or a style that changed since recording", () => {
    const { tape } = recordSession()
    const changed = Tape.library({
      styles: { light: compile(light), dark: compile(Theme.extend(dark, { accent: "#000000" })) },
      statuses: [StopStatus],
      data: { "stops@v1": rows }
    })
    expect(() => Tape.golden(tape, changed)).toThrow(/style "dark" changed/)
    const otherData = Tape.library({ styles: { light: compile(light) }, statuses: [StopStatus], data: { "stops@v1": rows.slice(1) } })
    expect(() => Tape.golden(tape, otherData)).toThrow(/has hash/)
  })

  it("a fork diverges exactly at the frame it was cut", () => {
    const { lib, tape } = recordSession()
    const base = Tape.golden(tape, lib)
    const at = 25
    const forked = Tape.fork(tape, at, [
      { frame: at, event: { _tag: "SetState", key: "selectedRoute", value: "R3" } },
      ...tape.events.filter((e) => e.frame >= at)
    ])
    expect(Tape.firstDivergence(base, Tape.golden(forked, lib))).toBe(at)
    // the same events again: no divergence
    expect(Tape.firstDivergence(base, Tape.golden(Tape.fork(tape, at, tape.events.filter((e) => e.frame >= at)), lib))).toBe(-1)
    expect(() => Tape.fork(tape, at, [{ frame: at - 1, event: { _tag: "Pointer", kind: "up", x: 0, y: 0 } }])).toThrow(/fork frame/)
  })

  it("settle reaches the same map as playing up to the frame", () => {
    const { lib, tape } = recordSession()
    for (const frame of [9, 20, 35, 59]) {
      const full = Tape.recorderTarget(tape, lib)
      const p = Tape.player(tape, full.target, full.recorder)
      while (p.frame <= frame) p.step()
      const short = Tape.recorderTarget(tape, lib)
      for (const e of Tape.settle(tape, frame)) Tape.apply(short.target, e)
      expect(short.recorder.style).toEqual(full.recorder.style)
      expect(short.recorder.globalState).toEqual(full.recorder.globalState)
      expect([...short.recorder.featureState]).toEqual([...full.recorder.featureState])
      expect(short.recorder.zoom).toBe(full.recorder.zoom)
    }
  })

  it("seek brings a map that played further back to an earlier frame", () => {
    const { lib, tape } = recordSession()
    const ahead = Tape.recorderTarget(tape, lib)
    const p = Tape.player(tape, ahead.target, ahead.recorder)
    while (!p.done) p.step()
    for (const e of Tape.seek(tape, 12, lib)) Tape.apply(ahead.target, e)
    const exact = Tape.recorderTarget(tape, lib)
    const q = Tape.player(tape, exact.target, exact.recorder)
    while (q.frame <= 12) q.step()
    expect(ahead.recorder.style).toEqual(exact.recorder.style)
    expect(ahead.recorder.globalState).toEqual(exact.recorder.globalState)
    expect(ahead.recorder.featureState.get("stops/S3")).toEqual(exact.recorder.featureState.get("stops/S3"))
  })

  it("the same tape makes different calls on web and native", () => {
    const { tape } = recordSession()
    const web = Tape.golden(tape, libraryFor(Target.maplibreGL(6)))
    const native = Tape.golden(tape, libraryFor(Target.maplibreReactNative11))
    const legacy = Tape.golden(tape, libraryFor(Target.maplibreNativeLegacy))
    const at = (logs: ReadonlyArray<Tape.FrameLog>, f: number) => logs.find((l) => l.frame === f)!.ops
    expect(at(web, 20)).toEqual(["setGlobalStateProperty(selectedRoute) ← \"R1\""])
    expect(at(native, 20).every((o) => o.startsWith("setPaintProperty(stop-dots"))).toBe(true)
    expect(at(legacy, 9).some((o) => o.startsWith("setFilter(stop-dots::Selected)"))).toBe(true)
    // loads and feature-state look the same on both; the first state change is where they part
    expect(Tape.firstDivergence(web, native)).toBe(20)
  })
})
