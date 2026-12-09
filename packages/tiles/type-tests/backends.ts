// Backend capabilities are in the types: tiers, encoding, and what a pipeline needs.
import * as Effect from "effect/Effect"
import { Backend, Compose, FlatGeobuf, PMTiles, TileCache, TileService, Xyz } from "../src/index.ts"

declare const catalog: TileService.Catalog
const at = { dataset: "10000", source: "stops", z: 12, x: 2411, y: 1714 } as const

const live = Backend.tiler(catalog, { version: "v1" })
const xyz = Xyz.make({ tilejson: () => "/xyz/stops.json" })
const baked = PMTiles.make({ tier: "prestyled", version: "v1", url: () => "/stops.pmtiles" })
const fgb = FlatGeobuf.make({ url: () => "/stops.fgb", plans: { derived: { sources: {} }, prestyled: { sources: {} } } as never, version: "v1" })

// tilers make every tier
export const a = Backend.getTile(live, { ...at, tier: "prestyled" })
export const b = Backend.getTile(fgb, { ...at, tier: "derived" })

// a remote XYZ server has the tiles it has: raw
export const c = Backend.getTile(xyz, { ...at, tier: "raw" })
// @ts-expect-error: a remote XYZ server can't make prestyled tiles
export const d = Backend.getTile(xyz, { ...at, tier: "prestyled" })

// an archive answers the tier it was baked with, and nothing else
// @ts-expect-error: this archive was baked as prestyled
export const e = Backend.getTile(baked, { ...at, tier: "raw" })

// a fallback makes the tiers of both sides
const chain = baked.pipe(Compose.withRetry(), Compose.withFallback(xyz))
export const f = Backend.getTile(chain, { ...at, tier: "raw" })
export const g = Backend.getTile(chain, { ...at, tier: "prestyled" })
// @ts-expect-error: neither side makes derived tiles
export const h = Backend.getTile(chain, { ...at, tier: "derived" })

// encodings: raster can't stand in for vector tiles, or fall back to them
const satellite = PMTiles.make({ tier: "raw", encoding: "png", url: () => "/sat.pmtiles" })
// @ts-expect-error: the TileService serves MVT; this backend holds PNG
export const i = Backend.layer(satellite)
// @ts-expect-error: falling back from PNG to MVT tiles
export const j = satellite.pipe(Compose.withFallback(live))

// a cache is a requirement until a TileCache Layer is provided
const cached = live.pipe(Compose.withCache)
// @ts-expect-error: TileCache not provided
export const k: Effect.Effect<Backend.Served, Backend.BackendFailure> = cached.getTile({ ...at, tier: "raw" })
export const l: Effect.Effect<Backend.Served, Backend.BackendFailure> = Effect.provide(cached.getTile({ ...at, tier: "raw" }), TileCache.memory())

// tiers and services are readable off a pipeline
export const m: Backend.TiersOf<typeof chain> = "prestyled"
// @ts-expect-error: not a tier of the chain
export const n: Backend.TiersOf<typeof chain> = "derived"
export const o: Backend.ServicesOf<typeof cached> = null as unknown as TileCache.TileCache

// capabilities only narrow: a backend that makes every tier stands in for a raw-only one, not the reverse
export const p: Backend.TileBackend<"raw"> = live
// @ts-expect-error: a raw-only backend can't be widened to every tier
export const q: Backend.TileBackend<TileService.Tier> = xyz
