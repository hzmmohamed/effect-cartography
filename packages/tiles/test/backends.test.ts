import { VectorTile } from "@mapbox/vector-tile"
import { Compile, Expr, Layer, Split, Style } from "@stagemap/style"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Schema from "effect/Schema"
import Config from "flatgeobuf/lib/mjs/config.js"
import { PbfReader } from "pbf"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { Backend, Compose, FlatGeobuf, PMTiles, TileCache, TileService, Vector, Xyz } from "../src/index.ts"
import { catalog, clusters, data, light, plans, style, tileAt } from "./fixture.ts"
import { serve, type Served } from "./serve.ts"

const DATASET = "3000"
const version = Backend.planVersion(plans)
const at = (z: number, dx = 0, dy = 0) => {
  const c = tileAt(31.2357, 30.0444, z)
  return { z, x: c.x + dx, y: c.y + dy }
}
const req = (tier: TileService.Tier, z: number, dx = 0, dy = 0): TileService.TileRequest => ({ dataset: DATASET, source: "stops", tier, ...at(z, dx, dy) })
const run = <A, E>(e: Effect.Effect<A, E, TileCache.TileCache>) => Effect.runPromise(Effect.provide(e, TileCache.memory()))
const local = Backend.tiler(catalog, { version })

/** Features of every layer, sorted by id, with their tile-space geometry: equal sets compare equal whatever their order. */
const features = (bytes: Uint8Array) => {
  if (bytes.byteLength === 0) return {}
  const tile = new VectorTile(new PbfReader(bytes))
  return Object.fromEntries(Object.entries(tile.layers).map(([name, l]) => [
    name,
    Array.from({ length: l.length }, (_, i) => {
      const f = l.feature(i)
      return { id: String(f.properties.id), properties: f.properties, geometry: f.loadGeometry().map((r) => r.map((p) => [p.x, p.y])) }
    }).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  ]))
}

/** The tiles a parity test reads: the centre and a neighbour at z10–z14. */
const sample = [10, 11, 12, 13, 14].flatMap((z) => [at(z), at(z, 1, 0)])

let server: Served
const stopsFgb = FlatGeobuf.write(data(3000) as unknown as ReadonlyArray<FlatGeobuf.WriteFeature>)

beforeAll(async () => {
  vi.spyOn(console, "debug").mockImplementation(() => {}) // flatgeobuf logs every range request
  const bake = async (tier: TileService.Tier) =>
    PMTiles.write(
      // every tile from z0 to z14 over the sample's area, as the demo's build step does
      sample.map((t) => ({ ...t, bytes: catalog(DATASET).getTile({ source: "stops", tier, ...t }).bytes })),
      { bounds: [31.1, 29.9, 31.4, 30.2], metadata: { stagemap: { tier, version, dataset: DATASET, source: "stops" } } }
    )
  server = await serve(
    { "/stops.prestyled.pmtiles": await bake("prestyled"), "/stops.raw.pmtiles": await bake("raw"), "/stops.fgb": stopsFgb },
    { "/xyz": Xyz.serve({ catalog, sample: (d) => data(Number(d)) }), "/tiles": (await import("../src/Server.ts")).handler(catalog) }
  )
})
afterAll(() => server.close())

const pmtiles = <T extends TileService.Tier>(tier: T, v: string | undefined = version) =>
  PMTiles.make({ tier, version: v, url: ({ source }) => `${server.base}/${source}.${tier}.pmtiles` })
const xyz = () => Xyz.make({ tilejson: ({ dataset, source }) => `${server.base}/xyz/${dataset}/${source}.json` })
const fgb = () => FlatGeobuf.make({ url: () => `${server.base}/stops.fgb`, plans, clusters: [clusters.spec], version })

describe("parity with the local tiler", () => {
  it("PMTiles (range requests) returns the tiler's bytes, for raw and prestyled archives", async () => {
    for (const tier of ["prestyled", "raw"] as const) {
      const b = pmtiles(tier)
      for (const t of sample) {
        const r = { dataset: DATASET, source: "stops", tier, ...t }
        const [a, l] = await Promise.all([Effect.runPromise(b.getTile(r)), Effect.runPromise(local.getTile(r))])
        expect(Buffer.from(a.bytes).equals(Buffer.from(l.bytes))).toBe(true)
        expect(a.layers).toEqual(l.layers)
        expect(a.via.servedBy).toBe("pmtiles")
      }
    }
    expect(server.log.some((l) => l.includes(".pmtiles bytes="))).toBe(true)
  })

  it("XYZ (TileJSON) returns the tiler's raw bytes", async () => {
    const b = xyz()
    for (const t of sample) {
      const r = { dataset: DATASET, source: "stops", tier: "raw" as const, ...t }
      const [a, l] = await Promise.all([Effect.runPromise(Backend.getTile(b, r)), Effect.runPromise(local.getTile(r))])
      expect(Buffer.from(a.bytes).equals(Buffer.from(l.bytes))).toBe(true)
    }
  })

  it("FlatGeobuf, tiled on the fly, has the same features for raw and prestyled point tiles", async () => {
    const b = fgb()
    for (const tier of ["raw", "prestyled"] as const) {
      for (const t of sample.filter((t) => tier === "raw" || t.z >= 13)) {
        const r = { dataset: DATASET, source: "stops", tier, ...t }
        const [a, l] = await Promise.all([Effect.runPromise(b.getTile(r)), Effect.runPromise(local.getTile(r))])
        expect(features(a.bytes)).toEqual(features(l.bytes))
      }
    }
    // a z14 tile reads a fraction of the file, once reads stop merging across large gaps (default 256 KB: fewer requests)
    Config.global.setExtraRequestThreshold(4096)
    const before = server.log.length
    await Effect.runPromise(b.getTile(req("raw", 14)))
    const ranges = server.log.slice(before).filter((l) => l.includes("/stops.fgb"))
    const read = ranges.reduce((s, l) => {
      const m = /bytes=(\d+)-(\d+)/.exec(l)
      return s + (m ? +m[2]! - +m[1]! + 1 : 0)
    }, 0)
    expect(read).toBeGreaterThan(0)
    Config.global.setExtraRequestThreshold(256 * 1024)
    expect(read).toBeLessThan(stopsFgb.byteLength / 4)
  })

  it("FlatGeobuf clusters at low zoom count every point in the tile", async () => {
    const r = req("derived", 11)
    const [a, l] = await Promise.all([Effect.runPromise(fgb().getTile(r)), Effect.runPromise(local.getTile(r))])
    const count = (bytes: Uint8Array) => {
      const fs = features(bytes)
      return (fs.stops?.length ?? 0) + (fs["stop-clusters"] ?? []).reduce((s, c) => s + Number(c.properties.count), 0)
    }
    // same points in the tile; clusters near its edges may group them differently (see FlatGeobuf.ts)
    expect(Math.abs(count(a.bytes) - count(l.bytes)) / count(l.bytes)).toBeLessThan(0.05)
  })
})

describe("TileJSON → Schema", () => {
  it("generates a Schema and a typed Source from vector_layers", async () => {
    const tj = await Effect.runPromise(Xyz.fetchTileJSON(`${server.base}/xyz/${DATASET}/stops.json`))
    expect(tj.vector_layers![0]!.fields).toEqual({ id: "String", route: "String", riders: "Number", capacity: "Number", mode: "String" })
    expect(tj.tiles[0]).toBe(`${server.base}/xyz/${DATASET}/stops/{z}/{x}/{y}.pbf`)
    const { stops } = Xyz.sources(tj)
    expect(stops!.geometry).toBe("Point")
    expect(stops!.idField).toBe("id")
    const decode = Schema.decodeUnknownSync(stops!.schema as Schema.Codec<unknown, unknown>)
    expect(decode({ id: "S1", route: "R1", riders: 3, capacity: 600, mode: "bus" })).toBeTruthy()
    expect(() => decode({ id: "S1", route: "R1", riders: "many", capacity: 600, mode: "bus" })).toThrow()
    // a remote source works in a style like any other (its field types are known at run time only; see codegen)
    const remote = Style.make(Layer.circle("remote", stops!, (s) => ({ radius: Expr.div(s.riders as Expr.Expr<number, `feature:${string}`>, 100) })))
    const spec = Compile.compileSync(remote, light).spec
    expect((spec.layers[0] as { paint: Record<string, unknown> }).paint["circle-radius"]).toEqual(["/", ["get", "riders"], 100])
  })

  it("maps prose descriptions to Unknown and writes the same Schema as TypeScript", () => {
    const tj: Xyz.TileJSON = {
      tilejson: "3.0.0",
      tiles: ["https://example.invalid/{z}/{x}/{y}.pbf"],
      vector_layers: [{ id: "water-ways", fields: { class: "One of: river, canal", width: "Number", "is-tunnel": "Boolean" } }],
      tilestats: { layers: [{ layer: "water-ways", geometry: "LineString" }] }
    }
    expect(Xyz.fieldType("One of: river, canal")).toBe("Unknown")
    const src = Xyz.codegen(tj, { from: "test" })
    expect(src).toContain(`export const waterWays = Source.geojson("water-ways", {`)
    expect(src).toContain(`    class: Schema.Unknown,`)
    expect(src).toContain(`    "is-tunnel": Schema.Boolean,`)
    expect(src).toContain(`  geometry: "LineString",`)
    expect(src).toContain(`  idField: "class"`)
  })
})

describe("cache keys", () => {
  it("are the same whatever the theme or app state: only the request and the content version", async () => {
    const split = Split.split(style, { placement: "server" })
    // app state (the selected route) is set on the map at run time and is not an input here at all
    const urls = (palette: typeof light) => {
      const compiled = Compile.compileSync(split.client, palette)
      const v = Vector.vectorize(compiled, { stops: { url: `x://stops/{z}/{x}/{y}?tier=prestyled&dataset=${DATASET}`, layers: ["stops", "stop-clusters"] } })
      return JSON.stringify(v.spec.sources)
    }
    const dark = { ...light, paper: "#111111", ink: "#eeeeee", accent: "#ff8800", warning: "#ff4444" } as typeof light
    expect(urls(dark)).toBe(urls(light))
    // the plan (and so the version) doesn't see the theme: tokens are baked as names
    expect(Backend.planVersion(Split.split(style, { placement: "server" }).plan)).toBe(Backend.planVersion(split.plan))
    const r = req("prestyled", 13)
    expect(Compose.cacheKey(version, r)).toBe(`${version}/${DATASET}/stops/prestyled/${r.z}/${r.x}/${r.y}`)
  })

  it("change with the plan, so a restyle that changes baked values misses", () => {
    const other = Split.split(style, { placement: "client" }).plan
    expect(Backend.planVersion({ ...plans, prestyled: other })).not.toBe(version)
  })

  it("a cached backend serves a repeat from the cache, attributed to the backend that made it", async () => {
    let made = 0
    const counting = Backend.tiler((d) => {
      made++
      return catalog(d)
    }, { version, name: "counting" })
    const cached = counting.pipe(Compose.withCache)
    const [first, second] = await run(Effect.all([cached.getTile(req("derived", 12)), cached.getTile(req("derived", 12))]))
    expect(made).toBe(1)
    expect(first!.via.cache).toBe("miss")
    expect(second!.via).toMatchObject({ cache: "hit", servedBy: "counting" })
    expect(Buffer.from(second!.bytes).equals(Buffer.from(first!.bytes))).toBe(true)
  })
})

describe("retry and fallback", () => {
  const flaky = (failures: number, retryable = true) => {
    let calls = 0
    const b = Backend.make({
      name: "flaky",
      storage: "tiler",
      encoding: "mvt",
      tiers: ["raw"],
      version: "1",
      make: (request) =>
        ++calls <= failures
          ? Effect.fail(new Backend.BackendError({ backend: "flaky", request, reason: `failure ${calls}`, retryable }))
          : Effect.succeed({ bytes: new Uint8Array([1]), layers: {}, ms: 0 })
    })
    return { b, calls: () => calls }
  }

  it("retries retryable failures with backoff, and reports the attempts", async () => {
    const f = flaky(2)
    const tile = await Effect.runPromise(f.b.pipe(Compose.withRetry({ times: 3, base: 1 })).getTile(req("raw", 12)))
    expect(f.calls()).toBe(3)
    expect(tile.via.attempts).toBe(3)
  })

  it("doesn't retry final failures, and gives up after `times`", async () => {
    const final = flaky(5, false)
    const e1 = await Effect.runPromise(Effect.flip(final.b.pipe(Compose.withRetry({ times: 3, base: 1 })).getTile(req("raw", 12))))
    expect(final.calls()).toBe(1)
    expect(e1._tag).toBe("BackendError")
    const down = flaky(5)
    const e2 = await Effect.runPromise(Effect.flip(down.b.pipe(Compose.withRetry({ times: 2, base: 1 })).getTile(req("raw", 12))))
    expect(down.calls()).toBe(3)
    expect(e2._tag === "BackendError" && e2.reason).toBe("failure 3 (3 attempts)")
  })

  it("falls back to the next backend after retries, saying why", async () => {
    const chain = pmtiles("prestyled").pipe(
      Compose.withOutage(() => true),
      Compose.withRetry({ times: 2, base: 1 }),
      Compose.withFallback(Backend.tileServer(`${server.base}/tiles`, { version, name: "live" }))
    )
    const tile = await Effect.runPromise(Backend.getTile(chain, req("prestyled", 13)))
    expect(tile.via.servedBy).toBe("live")
    expect(tile.via.fellBack).toEqual(["pmtiles: simulated outage (3 attempts)"])
    expect(Buffer.from(tile.bytes).equals(Buffer.from((await Effect.runPromise(local.getTile(req("prestyled", 13)))).bytes))).toBe(true)
  })

  it("falls back for tiers the first backend doesn't make, and for archives baked for another style", async () => {
    const chain = pmtiles("prestyled").pipe(Compose.withFallback(local))
    const raw = await Effect.runPromise(Backend.getTile(chain, req("raw", 12)))
    expect(raw.via).toMatchObject({ servedBy: "tiler", fellBack: ["pmtiles: no raw tiles"] })
    const stale = pmtiles("prestyled", "0000000000000000").pipe(Compose.withRetry({ base: 1 }), Compose.withFallback(local))
    const t = await Effect.runPromise(stale.getTile(req("prestyled", 12)))
    expect(t.via.servedBy).toBe("tiler")
    expect(t.via.fellBack[0]).toMatch(/baked for style version .* the client has 0000000000000000$/)
  })

  it("an unsupported tier through the TileService is a typed TileError naming the backend", async () => {
    const e = await Effect.runPromise(Effect.flip(Effect.provide(TileService.getTile(req("prestyled", 12)), Backend.layer(xyz()))))
    expect(e._tag).toBe("TileError")
    expect(e.reason).toBe(`xyz has no "prestyled" tiles (it has: raw)`)
  })
})

describe("de-duplication", () => {
  const slow = () => {
    let started = 0, interrupted = 0
    const b = Backend.make({
      name: "slow",
      storage: "tiler",
      encoding: "mvt",
      tiers: ["raw"],
      version: "1",
      make: () =>
        Effect.sync(() => started++).pipe(
          Effect.andThen(Effect.sleep(20)),
          Effect.as({ bytes: new Uint8Array([7]), layers: { stops: 1 }, ms: 20 }),
          Effect.onInterrupt(() => Effect.sync(() => interrupted++))
        )
    })
    return { b: b.pipe(Compose.withDedup), started: () => started, interrupted: () => interrupted }
  }

  it("concurrent requests for one tile share one fetch", async () => {
    const s = slow()
    const tiles = await Effect.runPromise(Effect.all([s.b.getTile(req("raw", 12)), s.b.getTile(req("raw", 12)), s.b.getTile(req("raw", 13))], { concurrency: "unbounded" }))
    expect(s.started()).toBe(2)
    expect(tiles.map((t) => t.via.shared)).toEqual([false, true, false])
  })

  it("interrupting one waiter leaves the others; interrupting all stops the fetch", async () => {
    const s = slow()
    const both = await Effect.runPromise(Effect.gen(function*() {
      const a = yield* Effect.forkChild(s.b.getTile(req("raw", 12)))
      const b = yield* Effect.forkChild(s.b.getTile(req("raw", 12)))
      yield* Effect.sleep(5)
      yield* Fiber.interrupt(a)
      return yield* Fiber.join(b)
    }))
    expect(both.bytes).toEqual(new Uint8Array([7]))
    expect(s.interrupted()).toBe(0)

    const exit = await Effect.runPromise(Effect.gen(function*() {
      const a = yield* Effect.forkChild(s.b.getTile(req("raw", 14)))
      const b = yield* Effect.forkChild(s.b.getTile(req("raw", 14)))
      yield* Effect.sleep(5)
      yield* Fiber.interrupt(a)
      yield* Fiber.interrupt(b)
      yield* Effect.sleep(5)
      return yield* Fiber.await(b)
    }))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(s.interrupted()).toBe(1)
  })
})
