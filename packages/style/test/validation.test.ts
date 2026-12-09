import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { Compile, Runtime, Source, Validation } from "../src/index.ts"
import { light, stops, style } from "./fixture.ts"

const point = { type: "Point", coordinates: [31.2, 30.0] } as const
const good = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    geometry: point,
    properties: { id: `s${i}`, name: `Stop ${i}`, route: "R1", riders: i, capacity: 100, mode: "bus" as const }
  }))
const withBad = (n: number, at: number) => {
  const rows: Array<unknown> = good(n)
  rows[at] = { geometry: point, properties: { ...good(1)[0]!.properties, riders: "lots" } }
  return rows
}

/** A map that only records what `setData` received. */
const fakeMap = () => {
  const loaded: Array<unknown> = []
  const map: Runtime.MapLike = {
    setGlobalStateProperty: () => {},
    setFeatureState: () => {},
    getSource: () => ({ setData: (fc: unknown) => loaded.push(fc) }),
    setStyle: () => {},
    getZoom: () => 12
  }
  return { live: Runtime.attach(map, Compile.compileSync(style, light)), loaded }
}

const run = <A, E>(eff: Effect.Effect<A, E>, level?: Validation.Level) =>
  Effect.runSyncExit(level ? eff.pipe(Effect.provideService(Validation.Validation, level)) : eff)

const errorOf = (exit: Exit.Exit<unknown, Validation.DataError>) => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure")
  const e = exit.cause.reasons.find((r) => r._tag === "Fail")
  if (!e || e._tag !== "Fail") throw new Error("expected a typed failure")
  return e.error
}

describe("Validation levels", () => {
  it("Full is the default and checks every record with Schema.is", () => {
    const { live, loaded } = fakeMap()
    const exit = run(Runtime.load(live, stops, good(500)))
    expect(Exit.isSuccess(exit) && exit.value).toMatchObject({ level: "Full", checked: 500, total: 500, check: "is" })
    expect(loaded).toHaveLength(1)
  })

  it("Full rejects a bad record with its index and the Schema's message, and leaves the map alone", () => {
    const { live, loaded } = fakeMap()
    const err = errorOf(run(Runtime.load(live, stops, withBad(500, 321))))
    expect(err).toBeInstanceOf(Validation.DataError)
    expect(err).toMatchObject({ _tag: "DataError", source: "stops", index: 321, failed: 1, checked: 500, level: "Full" })
    expect(err.message).toContain("Expected number")
    expect(err.message).toContain("riders")
    expect(loaded).toHaveLength(0)
  })

  it("Full collects every failing record (up to a cap)", () => {
    const rows = withBad(100, 3)
    rows[7] = { geometry: point, properties: { id: 1 } }
    rows[9] = "not a feature"
    const r = Validation.check(stops, rows, Validation.Full)
    expect(r._tag === "Err" && r.error.issues.map((i) => i.index)).toEqual([3, 7, 9])
  })

  it("Trusted checks nothing: a bad record reaches the map", () => {
    const { live, loaded } = fakeMap()
    const exit = run(Runtime.load(live, stops, withBad(100, 5)), Validation.Trusted)
    expect(Exit.isSuccess(exit) && exit.value).toMatchObject({ checked: 0, check: "none" })
    expect((loaded[0] as any).features[5].properties.riders).toBe("lots")
  })

  it("rejects a payload of the wrong shape at every level, even Trusted", () => {
    for (const level of [Validation.Full, Validation.Trusted, Validation.HashMatch, Validation.Sampled({ rate: 0.1 })]) {
      const r = Validation.check(stops, { nope: true }, level)
      expect(r._tag === "Err" && r.error.index).toBe(-1)
    }
  })

  it("can be chosen with a Layer instead of provideService", () => {
    const { live } = fakeMap()
    const exit = Effect.runSyncExit(Runtime.load(live, stops, withBad(10, 1)).pipe(Effect.provide(Validation.layer(Validation.Trusted))))
    expect(Exit.isSuccess(exit)).toBe(true)
  })
})

describe("Sampled", () => {
  it("picks the same indices for the same seed, different ones for another seed", () => {
    const a = Validation.sampleIndices(50_000, 0.01, 7)
    expect(Validation.sampleIndices(50_000, 0.01, 7)).toEqual(a)
    expect(Validation.sampleIndices(50_000, 0.01, 8)).not.toEqual(a)
    expect(a.length).toBeGreaterThan(400)
    expect(a.length).toBeLessThan(600)
    expect(a.every((i, k) => i >= 0 && i < 50_000 && (k === 0 || i > a[k - 1]!))).toBe(true)
  })

  it("rate 1 checks everything", () => {
    expect(Validation.sampleIndices(10, 1, 3)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  })

  it("catches a bad record exactly when its index is sampled", () => {
    const level = Validation.Sampled({ rate: 0.05, seed: 11 })
    const picked = Validation.sampleIndices(2_000, 0.05, 11)
    const inSample = picked[3]!
    const outOfSample = [...Array(2_000).keys()].find((i) => !picked.includes(i))!
    const hit = Validation.check(stops, withBad(2_000, inSample), level)
    const miss = Validation.check(stops, withBad(2_000, outOfSample), level)
    expect(hit._tag === "Err" && hit.error.index).toBe(inSample)
    expect(miss._tag === "Ok" && miss.value.report.checked).toBe(picked.length)
  })

  it("rejects a rate outside (0, 1]", () => {
    expect(() => Validation.Sampled({ rate: 0 })).toThrow(RangeError)
    expect(() => Validation.Sampled({ rate: 1.5 })).toThrow(RangeError)
  })
})

describe("HashMatch and envelopes", () => {
  it("skips checks when the envelope's hash matches", () => {
    const { live, loaded } = fakeMap()
    const env = Source.envelope(stops, withBad(100, 4) as ReturnType<typeof good>)
    const exit = run(Runtime.load(live, stops, env), Validation.HashMatch)
    expect(Exit.isSuccess(exit) && exit.value).toMatchObject({ level: "HashMatch", checked: 0 })
    expect(Exit.isSuccess(exit) && exit.value.fellBack).toBeUndefined()
    expect(loaded).toHaveLength(1)
  })

  it("falls back to Full on a hash mismatch, and says so", () => {
    const stale = { schema: "0000000000000000", features: good(50) }
    const r = Validation.check(stops, stale, Validation.HashMatch)
    expect(r._tag === "Ok" && r.value.report).toMatchObject({ checked: 50, check: "is" })
    expect(r._tag === "Ok" && r.value.report.fellBack).toMatch(/schema hash 0000000000000000 ≠ ours/)
    const bad = Validation.check(stops, { ...stale, features: withBad(50, 2) }, Validation.HashMatch)
    expect(bad._tag === "Err" && bad.error.index).toBe(2)
  })

  it("falls back to Full for a bare array (no hash to compare)", () => {
    const r = Validation.check(stops, good(5), Validation.HashMatch)
    expect(r._tag === "Ok" && r.value.report).toMatchObject({ checked: 5, fellBack: "no envelope, so no hash to compare" })
  })
})

describe("transforming schemas", () => {
  const counts = Source.geojson("counts", {
    schema: Schema.Struct({ id: Schema.String, n: Schema.NumberFromString }),
    geometry: "Point",
    idField: "id"
  })
  const wire = [{ geometry: point, properties: { id: "a", n: "42" } }]

  it("are decoded, and the decoded values are what loads", () => {
    const r = Validation.check(counts, wire, Validation.Full)
    expect(r._tag === "Ok" && r.value.report.check).toBe("decode")
    expect(r._tag === "Ok" && r.value.features[0]!.properties.n).toBe(42)
  })

  it("make Sampled and a matching HashMatch decode everything", () => {
    for (const level of [Validation.Sampled({ rate: 0.01 }), Validation.HashMatch]) {
      const r = Validation.check(counts, { schema: Source.schemaHash(counts), features: wire }, level)
      expect(r._tag === "Ok" && r.value.report).toMatchObject({ checked: 1, check: "decode" })
      expect(r._tag === "Ok" && r.value.report.fellBack).toMatch(/transforms/)
    }
  })

  it("are detected through the AST; plain schemas are not", () => {
    expect(Validation.hasTransformation(counts.schema.ast)).toBe(true)
    expect(Validation.hasTransformation(stops.schema.ast)).toBe(false)
  })
})

describe("Source.schemaHash", () => {
  const make = (fields: Schema.Struct.Fields) => Source.geojson("x", { schema: Schema.Struct(fields), geometry: "Point", idField: "id" })
  const base = { id: Schema.String, speed: Schema.Number, occupancy: Schema.Literals(["low", "high"]) }
  const h = Source.schemaHash(make(base))

  it("is 16 hex digits and stable for the same Schema built twice", () => {
    expect(h).toMatch(/^[0-9a-f]{16}$/)
    expect(Source.schemaHash(make({ ...base }))).toBe(h)
    expect(Source.schemaHash(make({ occupancy: base.occupancy, id: Schema.String, speed: Schema.Number }))).not.toBe(h) // field order is part of the struct
  })

  it("changes when a field is added, removed, renamed or retyped", () => {
    const { speed: _, ...withoutSpeed } = base
    const variants: Array<Schema.Struct.Fields> = [
      { ...base, heading: Schema.Number },
      withoutSpeed,
      { id: base.id, velocity: Schema.Number, occupancy: base.occupancy },
      { ...base, speed: Schema.String },
      { ...base, occupancy: Schema.Literals(["low", "high", "full"]) },
      { ...base, speed: Schema.optional(Schema.Number) },
      { ...base, speed: Schema.Number.check(Schema.isFinite()) }
    ]
    const hashes = variants.map((v) => Source.schemaHash(make(v)))
    expect(new Set([h, ...hashes]).size).toBe(variants.length + 1)
  })

  it("ignores documentation annotations", () => {
    expect(Source.schemaHash(make({ ...base, speed: Schema.Number.annotate({ description: "km/h" }) }))).toBe(h)
  })

  it("matches the fixture's stops hash in an envelope", () => {
    expect(Source.envelope(stops, []).schema).toBe(Source.schemaHash(stops))
  })
})
