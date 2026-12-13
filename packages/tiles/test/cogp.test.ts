// COGP: predicates lowered from styles, style-driven access, the backend against the local tiler, the typed schema, the GPU columns.
// Fixtures: test/fixtures/*.cogp.parquet, made from fixture.ts's data by experiments/cogp/fixture.ts.
import { VectorTile } from "@mapbox/vector-tile"
import { CogpReader, toGeoJSON } from "@cogp/reader"
import { Expr, Gpu, Layer, Split, Style } from "@stagemap/style"
import * as Effect from "effect/Effect"
import { readFileSync } from "node:fs"
import { PbfReader } from "pbf"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Backend } from "../src/index.ts"
import { Cogp, CogpAccess, CogpGpu, CogpSchema, Predicate } from "../src/cogp.ts"
import { catalog, clusters, data, load, plans, selected, stops, style, tileAt } from "./fixture.ts"
import { serve, type Served } from "./serve.ts"

const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`fixtures/${name}`, import.meta.url)))
const files = { "/stops.cogp.parquet": fixture("stops.cogp.parquet"), "/stops.rg256.cogp.parquet": fixture("stops.rg256.cogp.parquet") }
let server: Served
beforeAll(async () => {
  server = await serve(files)
})
afterAll(() => server.close())

const node = (e: Expr.Expr<unknown, any>) => e.node
const local = Backend.tiler(catalog, { version: "v" })
const prestyled = Split.split(style, { placement: "server" })
const options = (o: Partial<CogpAccess.Options> = {}): CogpAccess.Options => ({
  styles: { raw: style, derived: style, prestyled: prestyled.client },
  plans,
  clusters: [clusters.spec],
  ...o
})
const ids = (bytes: Uint8Array, layer = "stops") => {
  const l = new VectorTile(new PbfReader(bytes)).layers[layer]
  return Array.from({ length: l?.length ?? 0 }, (_, i) => String(l!.feature(i).properties.id)).sort()
}

describe("Predicate.lower", () => {
  const lower = (e: Expr.Expr<boolean, any>, o?: Predicate.LowerOptions) => Predicate.format(Predicate.lower(node(e), o).predicate)

  it("lowers comparisons of a stored field with a literal, on either side", () => {
    expect(lower(Expr.eq(stops.fields.route, "R1"))).toBe('route == "R1"')
    expect(lower(Expr.gt(100, stops.fields.riders))).toBe("riders < 100")
    expect(lower(Expr.all(Expr.eq(stops.fields.mode, "bus"), Expr.not(Expr.lt(stops.fields.riders, 5))))).toBe('(mode == "bus" and riders >= 5)')
    expect(lower(Expr.isNull(stops.fields.route))).toBe("route == null")
  })

  it("folds app state only when given, and keeps a row whenever it can't tell", () => {
    const onRoute = Expr.any(Expr.isNull(Expr.state(selected)), Expr.eq(stops.fields.route, Expr.state(selected)))
    expect(lower(onRoute)).toBe("true")
    expect(lower(onRoute, { state: { selected: "R2" } })).toBe('route == "R2"')
    expect(lower(onRoute, { state: { selected: null } })).toBe("true")
    expect(lower(Expr.gt(Expr.zoom, 12))).toBe("true")
    expect(lower(Expr.all(Expr.gt(Expr.zoom, 12), Expr.eq(stops.fields.mode, "bus")))).toBe('mode == "bus"')
  })

  it("lowers a derived field only when the file stores it, and a boolean match as a set", () => {
    expect(lower(Expr.gt(load, 1))).toBe("true")
    expect(lower(Expr.gt(load, 1), { stored: { load: "__load" } })).toBe("__load > 1")
    expect(lower(Expr.match(stops.fields.mode, { bus: true, metro: false }))).toBe('mode in ["bus"]')
  })

  it("checks row-group ranges conservatively", () => {
    const r = (min: unknown, max: unknown, nulls = false) => () => ({ min, max, nulls })
    const p = (e: Expr.Expr<boolean, any>) => Predicate.lower(node(e)).predicate
    expect(Predicate.mayMatch(p(Expr.gt(stops.fields.riders, 500)), r(0, 400))).toBe(false)
    expect(Predicate.mayMatch(p(Expr.gt(stops.fields.riders, 500)), r(0, 600))).toBe(true)
    expect(Predicate.mayMatch(p(Expr.eq(stops.fields.mode, "metro")), r("bus", "microbus"))).toBe(true) // strings: a range, not a set
    expect(Predicate.mayMatch(p(Expr.eq(stops.fields.mode, "metro")), r("bus", "bus"))).toBe(false)
    expect(Predicate.mayMatch(p(Expr.neq(stops.fields.mode, "bus")), r("bus", "bus"))).toBe(false)
    expect(Predicate.mayMatch(p(Expr.eq(stops.fields.mode, "metro")), () => undefined)).toBe(true) // no statistics
    expect(Predicate.toQuery(p(Expr.all(Expr.eq(stops.fields.mode, "bus"), Expr.gt(stops.fields.riders, 3))))).toEqual({
      $and: [{ mode: { $eq: "bus" } }, { riders: { $gt: 3 } }]
    })
  })
})

describe("CogpAccess: the style picks columns, rows and level", () => {
  it("reads the fields the drawn layers read, with derivation inputs and the id, per zoom", () => {
    expect(CogpAccess.plan(options(), { source: "stops", z: 14, tier: "raw" }).columns).toEqual(["capacity", "id", "mode", "riders", "route"])
    // clustered: the cluster layer's aggregates are point fields
    const z11 = CogpAccess.plan(options(), { source: "stops", z: 11, tier: "derived" })
    expect(z11.columns).toEqual(["capacity", "id", "mode", "riders", "route"])
    expect(z11.complete).toBe(true)
  })

  it("reads baked columns for the client's style version, and renames them", () => {
    const p = CogpAccess.plan(options({ baked: { tag: "t1" } }), { source: "stops", z: 14, tier: "prestyled" })
    expect(p.columns).toEqual(["__p_dots_circle-color__t1", "__p_dots_circle-radius__t1", "id", "route"])
    expect(p.rename["__p_dots_circle-radius__t1"]).toBe("__p_dots_circle-radius")
  })

  it("lowers visibleWhen with state, and thins only layers that opt in", () => {
    const p = CogpAccess.plan(options({ state: () => ({ selected: "R1" }) }), { source: "stops", z: 14, tier: "raw" })
    expect(Predicate.format(p.filter)).toBe('route == "R1"')
    expect(p.complete).toBe(true)
    expect(CogpAccess.plan(options({ thinnable: ["dots"] }), { source: "stops", z: 14, tier: "raw" }).complete).toBe(false)
  })
})

describe("Cogp backend", () => {
  const backend = (o: Partial<CogpAccess.Options> = {}, file = "stops.cogp.parquet", onRead?: (s: Cogp.ReadStats) => void) =>
    Cogp.make({
      url: () => `${server.base}/${file}`, plans: CogpAccess.bakedPlans(plans, [clusters.spec]), clusters: [clusters.spec], version: "v",
      access: CogpAccess.fromStyle(options({ baked: { tag: "t1" }, ...o })), ...(onRead ? { onRead } : {})
    })
  const at = (z: number) => tileAt(31.2357, 30.0444, z)

  it("has the local tiler's features, raw and pre-styled from baked columns, at every level", async () => {
    for (const z of [13, 14]) {
      for (const tier of ["raw", "prestyled"] as const) {
        const r = { dataset: "3000", source: "stops", tier, ...at(z) }
        const [a, l] = await Promise.all([Effect.runPromise(backend().getTile(r)), Effect.runPromise(local.getTile(r))])
        expect(ids(a.bytes)).toEqual(ids(l.bytes))
        if (tier === "prestyled") {
          // baked values read from the file are the ones the tiler bakes
          const props = (b: Uint8Array) => {
            const layer = new VectorTile(new PbfReader(b)).layers.stops!
            return Object.fromEntries(Array.from({ length: layer.length }, (_, i) => layer.feature(i).properties).map((p) => [p.id, p]))
          }
          const pa = props(a.bytes), pl = props(l.bytes)
          for (const id of Object.keys(pl).slice(0, 50)) expect(pa[id]).toEqual(pl[id])
        }
      }
    }
  })

  it("reads the file size from a range response, so a host that gzips the file (GitHub Pages) still works", async () => {
    // a gzipping host: a plain request's Content-Length is the compressed size; range responses are uncompressed
    const gzipping: typeof fetch = (input, init) => {
      const range = new Headers(init?.headers).get("range")
      return init?.method === "HEAD" || !range
        ? Promise.resolve(new Response(init?.method === "HEAD" ? null : "x", { status: 200, headers: { "content-length": "1234", "content-encoding": "gzip" } }))
        : fetch(input, init)
    }
    const b = Cogp.make({
      url: () => `${server.base}/stops.cogp.parquet`, plans: CogpAccess.bakedPlans(plans, [clusters.spec]), clusters: [clusters.spec], version: "v",
      access: CogpAccess.fromStyle(options({ baked: { tag: "t1" } })), fetch: gzipping
    })
    const r = { dataset: "3000", source: "stops", tier: "raw" as const, ...at(14) }
    const [a, l] = await Promise.all([Effect.runPromise(b.getTile(r)), Effect.runPromise(local.getTile(r))])
    expect(ids(a.bytes)).toEqual(ids(l.bytes))
    expect(await Cogp.byteLengthByRange(`${server.base}/stops.cogp.parquet`, fetch)).toBe(fixture("stops.cogp.parquet").byteLength)
  })

  it("refuses a file without the client's baked columns (another style version)", async () => {
    const exit = await Effect.runPromiseExit(backend({ baked: { tag: "zz" } }).getTile({ dataset: "3000", source: "stops", tier: "prestyled", ...at(14) }))
    expect(exit._tag).toBe("Failure")
    expect(JSON.stringify(exit)).toContain("baked for another style version")
  })

  it("skips row groups whose statistics can't match, and reads fewer bytes", async () => {
    const reads: Array<Cogp.ReadStats> = []
    const never = Style.make(Layer.circle("x", stops, (s) => ({ radius: 2, filter: Expr.gt(s.riders, 5000) })))
    const b = backend({ styles: { raw: never, derived: never, prestyled: never } }, "stops.rg256.cogp.parquet", (s) => reads.push(s))
    const before = server.log.length
    const tile = await Effect.runPromise(b.getTile({ dataset: "3000", source: "stops", tier: "raw", ...at(12) }))
    expect(ids(tile.bytes)).toEqual([])
    expect(reads[0]!.rowGroups.candidates).toBeGreaterThan(1)
    expect(reads[0]!.rowGroups.skipped).toBe(reads[0]!.rowGroups.candidates)
    // only the file's length (a one-byte range) and footer (trailer, then metadata): no column data
    expect(server.log.slice(before).filter((l) => l.includes("rg256") && l.startsWith("GET") && !l.endsWith("bytes=0-0")).length).toBeLessThanOrEqual(2)
  })
})

describe("CogpSchema", () => {
  it("types the file's attributes from its Parquet schema", async () => {
    const reader = await CogpReader.open(`${server.base}/stops.cogp.parquet`)
    const fields = Object.fromEntries(CogpSchema.fields(reader).map((f) => [f.name, f.type]))
    expect(fields).toMatchObject({ id: "String", route: "String", riders: "Number", capacity: "Number", mode: "String", __load: "Number" })
    expect(CogpSchema.geometryOf(reader)).toBe("Point")
    const source = CogpSchema.source(reader, "stops")
    expect(source.idField).toBe("id")
    expect(CogpSchema.codegen(reader, { id: "stops", from: "test" })).toContain("riders: Schema.NullOr(Schema.Number), // INT32")
  })
})

describe("CogpGpu", () => {
  it("builds the same GPU columns as Gpu.Columns.build, vectorised", async () => {
    const reader = await CogpReader.open(`${server.base}/stops.cogp.parquet`)
    const batch = await reader.read({ columns: ["id", "mode", "route", "riders", "capacity", "__load", "geometry"] })
    const layer = style.layers.find((l) => l.id === "dots") as Parameters<typeof Gpu.Lower.lower>[0]
    const plan = Gpu.Lower.lower(layer)
    const reference = Gpu.Columns.build(plan, new Gpu.Encode.Dictionary(plan.dictionary), toGeoJSON(batch).features as never)
    for (const stored of [{}, { load: "__load" }] as Array<Record<string, string>>) {
      const { columns } = CogpGpu.columns(plan, new Gpu.Encode.Dictionary(plan.dictionary), batch, { stored })
      expect(columns.features).toBe(reference.features)
      for (const [name, v] of reference.vertex) expect(Array.from(columns.vertex.get(name)!.data)).toEqual(Array.from(v.data))
      expect(columns.ids).toEqual(reference.ids)
    }
    expect(data(3000).length).toBe(batch.length)
  })
})
