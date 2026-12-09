import { VectorTile } from "@mapbox/vector-tile"
import { createExpression, latest } from "@maplibre/maplibre-gl-style-spec"
import { Evaluate } from "@stagemap/style"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { PbfReader } from "pbf"
import { describe, expect, it } from "vitest"
import { Http, Protocol, Server, TileService, Vector, Worker } from "../src/index.ts"
import { catalog, client, data, light, style, tileAt } from "./fixture.ts"

const center = (z: number) => tileAt(31.2357, 30.0444, z)
const hex = (c: { r: number; g: number; b: number }) =>
  "#" + [c.r, c.g, c.b].map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")
const decode = (bytes: Uint8Array) => new VectorTile(new PbfReader(bytes))
const featuresOf = (bytes: Uint8Array, layer: string) => {
  const l = decode(bytes).layers[layer]
  return l ? Array.from({ length: l.length }, (_, i) => l.feature(i)) : []
}
const run = <A, E>(e: Effect.Effect<A, E, TileService.TileService>) => Effect.runPromise(Effect.provide(e, TileService.local(catalog)))
const req = (tier: TileService.Tier, z: number): TileService.TileRequest => ({ dataset: "3000", source: "stops", tier, ...center(z) })

describe("tiers", () => {
  it("raw carries the fields as given and no clusters", async () => {
    const tile = await run(TileService.getTile(req("raw", 11)))
    const fs = featuresOf(tile.bytes, "stops")
    expect(fs.length).toBeGreaterThan(100)
    expect(Object.keys(fs[0]!.properties).sort()).toEqual(["capacity", "id", "mode", "riders", "route"])
    expect(decode(tile.bytes).layers["stop-clusters"]).toBeUndefined()
  })

  it("derived adds named derivations and clusters with aggregates", async () => {
    const tile = await run(TileService.getTile(req("derived", 11)))
    const cs = featuresOf(tile.bytes, "stop-clusters")
    expect(cs.length).toBeGreaterThan(0)
    const total = cs.reduce((s, c) => s + Number(c.properties.count), 0) + featuresOf(tile.bytes, "stops").length
    expect(total).toBeGreaterThan(100)
    expect(cs[0]!.properties).toMatchObject({ id: expect.stringMatching(/^c\d+/) })
    expect(Number(cs[0]!.properties.riders)).toBeGreaterThan(0)
    const z14 = featuresOf((await run(TileService.getTile(req("derived", 14)))).bytes, "stops")
    expect(z14[0]!.properties.__load).toBeCloseTo(Number(z14[0]!.properties.riders) / 600, 5)
  })

  it("prestyled carries only what the client reads, plus baked fields, and is smaller", async () => {
    const pre = await run(TileService.getTile(req("prestyled", 14)))
    const der = await run(TileService.getTile(req("derived", 14)))
    const f = featuresOf(pre.bytes, "stops")[0]!
    expect(Object.keys(f.properties).sort()).toEqual(["__p_dots_circle-color", "__p_dots_circle-radius", "id", "route"])
    expect(String(f.properties["__p_dots_circle-color"])).toMatch(/^@(warning|ink|accent)$/)
    expect(pre.bytes.byteLength).toBeLessThan(der.bytes.byteLength)
    const c = featuresOf((await run(TileService.getTile(req("prestyled", 10)))).bytes, "stop-clusters")[0]!
    expect(Object.keys(c.properties).sort()).toEqual(["__p_clusters_circle-color", "__p_clusters_circle-radius", "id"])
  })

  it("parity: the client style over prestyled tiles equals Evaluate of the original over raw features", async () => {
    const pre = await run(TileService.getTile(req("prestyled", 14)))
    const byId = new Map(data(3000).map((f) => [f.properties.id, f.properties]))
    const layer = (c: typeof client.prestyled, id: string) => c.spec.layers.find((l) => l.id === id) as any
    const ml = (key: string) => {
      const e = createExpression(layer(client.prestyled, "dots").paint[key], key, (latest as any).paint_circle[key])
      if (e.result !== "success") throw new Error(JSON.stringify(e.value))
      return e.value
    }
    const original = (style.layers[1] as any).paint as Record<string, any>
    for (const f of featuresOf(pre.bytes, "stops").slice(0, 200)) {
      const raw = byId.get(String(f.properties.id))!
      const radius = ml("circle-radius").evaluate({ zoom: 13.5 } as any, { type: "Point", properties: f.properties } as any)
      expect(radius).toBeCloseTo(Evaluate.node(original["circle-radius"], { zoom: 13.5, properties: raw }) as number, 9)
      const color = ml("circle-color").evaluate({ zoom: 13 } as any, { type: "Point", properties: f.properties } as any, {})
      expect(hex(color)).toBe(Evaluate.node(original["circle-color"], { properties: raw, palette: light }))
    }
  })

  it("fails with a typed error for an unknown tileset", async () => {
    const error = await run(Effect.flip(TileService.getTile({ ...req("raw", 3), source: "nope" })))
    expect(error._tag).toBe("TileError")
    expect(error.reason).toMatch(/no tileset "nope"/)
  })
})

describe("placements", () => {
  it("worker: answers in order and drops a request cancelled while queued", async () => {
    const { port1, port2 } = new MessageChannel()
    const stats = Worker.serve(port1, catalog)
    const replies: Array<Worker.FromWorker> = []
    const done = new Promise<void>((resolve) =>
      port2.addEventListener("message", (e) => {
        replies.push(e.data)
        if (replies.length === 2) resolve()
      }))
    port2.start()
    // all three arrive before the worker's first tick; #2 is cancelled while still queued
    for (const [id, z] of [[1, 12], [2, 13], [3, 14]] as const) port2.postMessage({ _tag: "Tile", id, request: req("derived", z) })
    port2.postMessage({ _tag: "Cancel", id: 2 })
    await done
    port1.close()
    expect(replies.map((r) => [r._tag, r.id])).toEqual([["Done", 1], ["Done", 3]])
    expect(stats).toEqual({ served: 2, cancelled: 1 })
  })

  it("worker: interrupting a request posts Cancel; a reply resumes the Effect", async () => {
    const posted: Array<Worker.ToWorker> = []
    let reply: ((m: Worker.FromWorker) => void) | undefined
    let terminated = false
    const fake = {
      postMessage: (m: unknown) => posted.push(m as Worker.ToWorker),
      addEventListener: (_: "message", f: (e: MessageEvent) => void) => (reply = (data) => f({ data } as MessageEvent)),
      terminate: () => (terminated = true)
    }
    const tile = await Effect.runPromise(Effect.scoped(Effect.provide(Effect.gen(function*() {
      const slow = yield* Effect.forkChild(TileService.getTile(req("raw", 3)))
      yield* Effect.sleep(1)
      yield* Fiber.interrupt(slow)
      const ok = yield* Effect.forkChild(TileService.getTile(req("raw", 4)))
      yield* Effect.sleep(1)
      reply!({ _tag: "Done", id: 1, tile: { bytes: new Uint8Array([1]), layers: { stops: 1 }, ms: 0.5 } })
      return yield* Fiber.join(ok)
    }), Worker.layer(() => fake))))
    expect(posted.map((m) => [m._tag, m.id])).toEqual([["Tile", 0], ["Cancel", 0], ["Tile", 1]])
    expect(tile.layers).toEqual({ stops: 1 })
    expect(terminated).toBe(true)
  })

  it("http: the same tiles over fetch, and interruption aborts the request", async () => {
    let cuts = 0
    const counting: TileService.Catalog = (d) => {
      const t = catalog(d)
      return { ...t, getTile: (r) => (cuts++, t.getTile(r)) }
    }
    const server = createServer(Server.handler(counting))
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const signals: Array<AbortSignal> = []
    const layer = Http.layer(base, (input, init) => {
      if (init?.signal) signals.push(init.signal)
      return fetch(input, init)
    })
    try {
      const tile = await Effect.runPromise(Effect.provide(TileService.getTile(req("prestyled", 13)), layer))
      const local = await run(TileService.getTile(req("prestyled", 13)))
      expect(Buffer.from(tile.bytes).equals(Buffer.from(local.bytes))).toBe(true)
      expect(tile.layers).toEqual(local.layers)
      expect(cuts).toBe(1)

      // a request that never answers: interruption must reach fetch's AbortSignal
      let seen: AbortSignal | undefined
      const hanging = Http.layer(base, (_, init) =>
        new Promise((_, reject) => {
          seen = init!.signal!
          seen.addEventListener("abort", () => reject(new Error("aborted")))
        }))
      const exit = await Effect.runPromiseExit(Effect.provide(
        Effect.gen(function*() {
          const f = yield* Effect.forkChild(TileService.getTile(req("raw", 9)))
          yield* Effect.sleep(5)
          yield* Fiber.interrupt(f)
          return yield* Fiber.join(f)
        }),
        hanging
      ))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(seen?.aborted).toBe(true)
      expect(signals).toHaveLength(1)
    } finally {
      server.close()
    }
  })
})

describe("MapLibre bridge", () => {
  it("routes protocol requests through the service, derives raw tiles on the client, and reports aborts", async () => {
    let load: ((p: { url: string }, a: AbortController) => Promise<{ data: ArrayBuffer }>) | undefined
    const events: Array<Protocol.TileEvent> = []
    const unregister = Protocol.register(
      { addProtocol: (_, f) => (load = f), removeProtocol: () => (load = undefined) },
      {
        run: (e, signal) => Effect.runPromise(Effect.provide(Effect.andThen(Effect.sleep(5), e), TileService.local(catalog)), { signal }),
        onTile: (e) => events.push(e),
        clientDerivations: () => ({ stops: client.derived.sources.get("stops")!.derivations })
      }
    )
    const { z, x, y } = center(14)
    const url = `stagemap://stops/${z}/${x}/${y}?tier=raw&dataset=3000`
    const res = await load!({ url }, new AbortController())
    const f = featuresOf(new Uint8Array(res.data), "stops")[0]!
    expect(f.properties.__load).toBeCloseTo(Number(f.properties.riders) / Number(f.properties.capacity), 5)
    expect(events[0]).toMatchObject({ outcome: "ok" })
    expect(events[0]!.clientMs).toBeGreaterThan(0)

    const abort = new AbortController()
    const pending = load!({ url }, abort)
    abort.abort()
    await expect(pending).rejects.toBeDefined()
    expect(events[1]).toMatchObject({ outcome: "aborted" })
    unregister()
    expect(load).toBeUndefined()
  })

  it("vectorize points layers at tile layers with promoted ids", () => {
    const v = Vector.vectorize(client.prestyled, {
      stops: { url: "stagemap://stops/{z}/{x}/{y}?tier=prestyled&dataset=1", layers: ["stops", "stop-clusters"] }
    })
    expect(v.spec.sources).toEqual({
      stops: { type: "vector", tiles: ["stagemap://stops/{z}/{x}/{y}?tier=prestyled&dataset=1"], maxzoom: 14, promoteId: { stops: "id", "stop-clusters": "id" } }
    })
    expect(v.spec.layers.map((l: any) => [l.id, l.source, l["source-layer"]])).toEqual([["clusters", "stops", "stop-clusters"], ["dots", "stops", "stops"]])
  })
})
