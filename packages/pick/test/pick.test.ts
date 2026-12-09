import { Layer, Split, Style } from "@stagemap/style"
import { Tiler, TileService } from "@stagemap/tiles"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Option from "effect/Option"
import { describe, expect, it } from "vitest"
import type { PickFeature } from "../src/Features.ts"
import * as Lookup from "../src/Lookup.ts"
import * as PickService from "../src/PickService.ts"
import * as PickTile from "../src/PickTile.ts"
import { gunzip, rasterize, unpack } from "../src/Raster.ts"
import * as Server from "../src/Server.ts"
import * as Spec from "../src/Spec.ts"
import * as Worker from "../src/Worker.ts"
import { at, catalog, engine, query, spec, stops, style, T, tilesets, Z } from "./fixture.ts"

const idAt = async (e: Lookup.Engine, px: number, py: number, zoom = Z) => (await e.pick(query(px, py, zoom)))?.id

describe("rasterizer", () => {
  const circle = (x: number, y: number): PickFeature => ({ layer: 0, id: "c", kind: "circle", geometry: [[{ x, y }]], properties: {} })
  const line = (pts: ReadonlyArray<readonly [number, number]>): PickFeature => ({
    layer: 0,
    id: "l",
    kind: "line",
    geometry: [pts.map(([x, y]) => ({ x, y }))],
    properties: {}
  })
  const covered = (r: ReturnType<typeof rasterize>, x: number, y: number) => r.stacks[r.pixels[y * r.size + x]!]!.length > 0

  it("covers exactly the pixels whose centres are within a circle's radius", () => {
    const r = rasterize([circle(50, 50)], [6.2], 100, 4)
    for (let y = 30; y < 70; y++) {
      for (let x = 30; x < 70; x++) {
        const d = Math.hypot(x + 0.5 - 50, y + 0.5 - 50)
        expect(covered(r, x, y), `pixel ${x},${y} at ${d.toFixed(2)}`).toBe(d <= 6.2)
      }
    }
  })

  it("covers a line's width, on both sides and around its ends", () => {
    const r = rasterize([line([[20, 50.0], [80, 50.0]])], [3], 100, 4) // 6 px wide
    expect(covered(r, 50, 47)).toBe(true) // centre 47.5: 2.5 px away
    expect(covered(r, 50, 52)).toBe(true) // 52.5: 2.5 px
    expect(covered(r, 50, 46)).toBe(false) // 46.5: 3.5 px
    expect(covered(r, 50, 53)).toBe(false)
    expect(covered(r, 82, 50)).toBe(true) // round end: 82.5 is 2.5 px past the end
    expect(covered(r, 84, 50)).toBe(false)
  })

  it("keeps a stack per pixel, topmost first, and counts what it drops", () => {
    const fs = [0, 1, 2, 3, 4, 5].map((i) => ({ ...circle(50, 50), id: i }))
    const r = rasterize(fs, fs.map(() => 3), 100, 4)
    expect(Array.from(r.stacks[r.pixels[50 * 100 + 50]!]!)).toEqual([5, 4, 3, 2])
    expect(r.truncated).toBeGreaterThan(0)
  })

  it("keeps the topmost feature of each visibility class, so nothing a filter could reveal is dropped", () => {
    // ten overlapping features alternating between two classes (say, two routes), depth 2
    const fs = Array.from({ length: 10 }, (_, i) => ({ ...circle(50, 50), id: i }))
    const r = rasterize(fs, fs.map(() => 3), 100, 2, fs.map((_, i) => i % 2))
    expect(Array.from(r.stacks[r.pixels[50 * 100 + 50]!]!)).toEqual([9, 8])
    expect(r.truncated).toBe(0)
  })

  it("reads the neighbour tiles when this tile's features reach past the tile buffer", async () => {
    // N: a 20 px circle centred 12 px into the next tile, outside this tile's 8 px buffer but covering its edge.
    // M: a circle as wide inside this tile, which is what tells the maker to look at the neighbours.
    const big = Style.make(Layer.circle("big", stops, () => ({ radius: 20 })))
    const point = (id: string, px: number, py: number) => {
      const p = at(px, py)
      return { geometry: { type: "Point", coordinates: [p.lng, p.lat] }, properties: { id, route: "R1" } }
    }
    const data = { stops: [point("N", 524, 200), point("M", 300, 400)], lines: [] }
    const plans = { derived: Split.split(big, { placement: "client" }).plan, prestyled: Split.split(big, { placement: "server" }).plan }
    const cat = TileService.cached(() => Tiler.make({ data, plans }))
    const bigSpec = Spec.make(big)
    const e = Lookup.make({ spec: bigSpec, dataset: "n", tier: "derived", load: PickTile.loader(bigSpec, { tilesets }, TileService.local(cat)) })
    expect((await e.pick(query(510, 200)))?.id).toBe("N") // 14 px from its centre, across the tile edge
    expect((await e.pick(query(500, 200)))?.id).toBe(undefined) // 24 px: out of reach
    const server = Server.engine({ catalog: cat, spec: bigSpec, tilesets })
    expect(server.at("n", "derived", query(510, 200), {})?.id).toBe("N")
  })

  it("the pick tile agrees with the exact distance test at circle edges and line widths", async () => {
    const e = engine()
    // A: centre (100, 100), reach 6 + 1 at z14. B: (104, 100) on top.
    expect(await idAt(e, 100, 100)).toBe("B")
    expect(await idAt(e, 93.3, 100)).toBe("A") // 6.7 px left of A: inside A only
    expect(await idAt(e, 92.4, 100)).toBe(undefined) // 7.6 px: outside both
    expect(await idAt(e, 110.6, 100)).toBe("B") // 6.6 px right of B
    expect(await idAt(e, 111.6, 100)).toBe(undefined)
    // L: y = 300, 8 px wide; C sits on it and is on top
    expect(await idAt(e, 150, 303.4)).toBe("L")
    expect(await idAt(e, 150, 296.6)).toBe("L")
    expect(await idAt(e, 150, 304.6)).toBe(undefined)
    expect(await idAt(e, 250, 300)).toBe("C")
  })

  it("evaluates the reach at the quarter level (radius grows with zoom)", async () => {
    const e = engine()
    // at z14.5 the radius is 6.5 px and the geometry is 2^0.5 bigger: 7.5 screen px is 5.3 tile px
    expect(await idAt(e, 94.9, 100, 14.5)).toBe("A")
    expect(await idAt(e, 94.0, 100, 14.5)).toBe(undefined)
  })
})

describe("state", () => {
  it("skips features hidden by state and finds the one beneath", async () => {
    const e = engine()
    expect(await idAt(e, 102, 100)).toBe("B")
    e.setState("route", "R1") // B is on R2
    expect(await idAt(e, 102, 100)).toBe("A")
    expect(await idAt(e, 250, 300)).toBe("L") // C hidden, the line beneath
    e.setState("route", "R2")
    expect(await idAt(e, 150, 300)).toBe(undefined) // the line is hidden, nothing beneath
    expect(await idAt(e, 250, 300)).toBe("C")
    e.setState("route", null)
    expect(await idAt(e, 250, 300)).toBe("C")
  })

  it("the server index honours the state it is sent", () => {
    const server = Server.engine({ catalog, spec, tilesets })
    const q = query(102, 100)
    expect(server.at("fixture", "derived", q, {})?.id).toBe("B")
    expect(server.at("fixture", "derived", q, { route: "R1" })?.id).toBe("A")
    expect(server.at("fixture", "derived", q, { route: "R3" })).toBeUndefined()
  })

  it("state never reaches the spec: it is read at lookup only", () => {
    expect(spec.layers.map((l) => l.keep)).toEqual([undefined, undefined])
    expect(spec.layers.every((l) => l.visible !== undefined)).toBe(true)
    expect(spec.layers[0]!.columns.map((c) => Spec.print(c.node))).toEqual(["get(route)"])
  })
})

describe("cache keys", () => {
  const request: PickTile.Request = { dataset: "fixture", tier: "derived", z: Z, x: T.x, y: T.y, level: 14.25 }
  const make = () => Effect.runPromise(PickTile.make(spec, { tilesets }, request).pipe(Effect.provide(TileService.local(catalog))))

  it("depend on data and style, never on user state", async () => {
    const before = await make()
    const engines = [engine(), engine()]
    engines[1]!.setState("route", "R1")
    await Promise.all(engines.map((e) => e.pick(query(100, 100, 14.25))))
    const after = await make()
    expect(after.key).toBe(before.key)
    expect(after.bytes).toEqual(before.bytes)
    expect(before.key).toBe(PickTile.key(spec, request))
    expect(before.key).not.toMatch(/R1|route|state/)
    // two users with different state share the tile
    const keys = new Set<string>()
    for (const e of engines) {
      const tiles: Array<string> = []
      const probe = Lookup.make({ spec, dataset: "fixture", tier: "derived", load: async () => before.bytes, onTile: (t) => tiles.push(t.key) })
      probe.setState("route", e === engines[0] ? null : "R2")
      await probe.pick(query(100, 100, 14.25))
      tiles.forEach((k) => keys.add(k))
    }
    expect([...keys]).toEqual([before.key])
  })

  it("change with the data, the tier, the level and the spec", () => {
    const k = PickTile.key(spec, request)
    expect(PickTile.key(spec, { ...request, dataset: "other" })).not.toBe(k)
    expect(PickTile.key(spec, { ...request, tier: "prestyled" })).not.toBe(k)
    expect(PickTile.key(spec, { ...request, level: 14.5 })).not.toBe(k)
    expect(PickTile.key(Spec.make(style, { depth: 8 }), request)).not.toBe(k)
    expect(PickTile.key(Spec.make(style, { layers: ["dots"] }), request)).not.toBe(k)
    expect(Spec.make(style).hash).toBe(spec.hash) // deterministic
  })

  it("the tile is compact and round-trips", async () => {
    const made = await make()
    const { header, features } = unpack(await gunzip(made.bytes))
    expect(header.key).toBe(made.key)
    expect(header.size).toBe(PickTile.sizeAt(14.25))
    expect(features.map((f) => f.id).sort()).toEqual(["A", "B", "C", "L"])
    expect(made.bytes.byteLength).toBeLessThan(made.rawBytes)
    expect(made.bytes.byteLength).toBeLessThan(1024)
  })
})

describe("levels", () => {
  it("round the fraction to a quarter without leaving the integer zoom", () => {
    expect([14, 14.1, 14.13, 14.4, 14.6, 14.86, 14.99].map(PickTile.levelFor)).toEqual([14, 14, 14.25, 14.5, 14.5, 14.75, 14.75])
    expect(PickTile.sizeAt(14)).toBe(512)
    expect(PickTile.sizeAt(14.75)).toBe(861)
  })

  it("above the tileset's deepest zoom, cut the ancestor tile the way MapLibre overzooms", async () => {
    const e = engine()
    // z16: geometry 4× bigger, so A and B (4 tile px apart at z14) are 16 px apart and no longer overlap
    expect((await e.pick({ point: at(100, 100), zoom: 16 }))?.id).toBe("A")
    expect((await e.pick({ point: at(104, 100), zoom: 16 }))?.id).toBe("B")
    expect((await e.pick({ point: at(95, 100), zoom: 16 }))?.id).toBe(undefined) // 5 tile px = 20 screen px at z16: out of reach
  })
})

describe("worker protocol", () => {
  it("cancels on interruption: the pick is dropped and its tile load aborted", async () => {
    const channel = new MessageChannel()
    let loading: (() => void) | undefined
    const started = new Promise<void>((r) => (loading = r))
    let aborted = false
    const served = Worker.serve(channel.port1 as unknown as Worker.Port, () => ({
      spec,
      dataset: "fixture",
      tier: "derived",
      load: (_r, signal) =>
        new Promise<Uint8Array>((_, reject) => {
          loading!()
          signal.addEventListener("abort", () => {
            aborted = true
            reject(new Error("aborted"))
          })
        })
    }))
    const port = Object.assign(channel.port2 as unknown as Worker.Port, { terminate: () => channel.port2.close() })
    const rt = ManagedRuntime.make(Worker.layer(() => port, { init: {}, egress: "nothing" }))
    try {
      const fiber = rt.runFork(PickService.pick(query(100, 100)))
      await started
      await Effect.runPromise(Fiber.interrupt(fiber))
      await new Promise((r) => setTimeout(r, 20))
      expect(aborted).toBe(true)
      expect(served.engine()!.stats).toMatchObject({ picks: 1, cancelled: 1, aborted: 1 })
    } finally {
      await rt.dispose()
      channel.port1.close()
    }
  })

  it("answers picks across the port, with state applied in the worker", async () => {
    const channel = new MessageChannel()
    Worker.serve(channel.port1 as unknown as Worker.Port, () => ({
      spec,
      dataset: "fixture",
      tier: "derived",
      load: PickTile.loader(spec, { tilesets }, TileService.local(catalog))
    }))
    const port = Object.assign(channel.port2 as unknown as Worker.Port, { terminate: () => channel.port2.close() })
    const rt = ManagedRuntime.make(Worker.layer(() => port, { init: {}, egress: "nothing" }))
    try {
      const first = await rt.runPromise(PickService.pick(query(102, 100)))
      expect(Option.getOrUndefined(first)?.id).toBe("B")
      const service = await rt.runPromise(Effect.gen(function*() {
        return yield* PickService.PickService
      }))
      service.setState("route", "R1")
      const second = await rt.runPromise(PickService.pick(query(102, 100)))
      expect(Option.getOrUndefined(second)).toMatchObject({ id: "A", layer: "dots", source: "stops", properties: { id: "A", route: "R1" } })
    } finally {
      await rt.dispose()
      channel.port1.close()
    }
  })

  it("hover: the latest move wins and onChange fires only on a change", async () => {
    const changes: Array<string> = []
    const rt = ManagedRuntime.make(
      Worker.layer(() => {
        const channel = new MessageChannel()
        Worker.serve(channel.port1 as unknown as Worker.Port, () => ({
          spec,
          dataset: "fixture",
          tier: "derived",
          load: PickTile.loader(spec, { tilesets }, TileService.local(catalog))
        }))
        return Object.assign(channel.port2 as unknown as Worker.Port, { terminate: () => (channel.port1.close(), channel.port2.close()) })
      }, { init: {}, egress: "nothing" })
    )
    try {
      let settled = 0
      const hover = await rt.runPromise(PickService.hover({
        onChange: (next) => changes.push(Option.match(next, { onNone: () => "-", onSome: (p) => String(p.id) })),
        onSettled: () => settled++
      }))
      hover.move(query(300, 50)) // nothing there, superseded
      hover.move(query(102, 100))
      await new Promise((r) => setTimeout(r, 200))
      hover.move(query(103, 100))
      await new Promise((r) => setTimeout(r, 50))
      hover.leave()
      expect(changes).toEqual(["B", "-"])
      expect(hover.superseded).toBe(1)
      expect(settled).toBe(2)
    } finally {
      await rt.dispose()
    }
  })
})
