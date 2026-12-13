// The tile pipeline behind the Backends page: pick a primary backend, then the
// same combinators whatever it is. The map only ever sees a TileService.
import { Backend, Compose, FlatGeobuf, PMTiles, type TileCache, type TileService, Xyz } from "@stagemap/tiles"
import { plans } from "../split/catalog.ts"
import { clusters } from "../split/style.ts"
import { fgbUrl, pmtilesUrl, tilejsonUrl, version } from "./assets.ts"
import * as Effect from "effect/Effect"

/** The live tile server (Server.handler under /tiles): every tier, cut per request. The fallback. */
const dev = (import.meta as { env?: { DEV?: boolean } }).env?.DEV ?? true

export const live = () => Backend.tileServer("/tiles", { name: "live tile server", version })

export const primaries = {
  /** A static file baked at build time for this style version: prestyled only. */
  pmtiles: () => PMTiles.make({ name: "PMTiles", tier: "prestyled", version, url: pmtilesUrl }),
  /** A static file of raw features, tiled in the page: every tier. */
  flatgeobuf: () => FlatGeobuf.make({ name: "FlatGeobuf", url: fgbUrl, plans, clusters: [clusters.spec], version, mergeGap: 16_384 }),
  /** A static columnar file with levels of detail, read as the style asks (columns, rows, level), tiled in the page: every tier. */
  cogp: () => lazy("COGP", "cogp", () => import("./cogp-backend.ts").then((m) => m.cogp())),
  /** Someone else's tile server: the tiles it has, so raw only. */
  xyz: () => Xyz.make({ name: "XYZ (TileJSON)", tilejson: tilejsonUrl }),
  live
} satisfies Record<string, () => Backend.TileBackend<never>>

export type Primary = keyof typeof primaries

/** A backend whose code loads on its first tile (a dynamic import), so the page doesn't ship it up front. */
function lazy(name: string, storage: Backend.Storage, load: () => Promise<Backend.TileBackend<TileService.Tier>>): Backend.TileBackend<TileService.Tier> {
  let loaded: Promise<Backend.TileBackend<TileService.Tier>> | undefined
  return Backend.build({
    name,
    storage,
    encoding: "mvt",
    tiers: ["raw", "derived", "prestyled"],
    version: `${storage}:${version}`,
    getTile: (request) => Effect.flatMap(Effect.promise(() => (loaded ??= load())), (b) => b.getTile(request))
  })
}

export interface Choice {
  readonly primary: Primary
  readonly cache: boolean
  /** While true, the primary fails like a dead CDN: retried, then the live server answers. */
  readonly outage: () => boolean
}

/** The best tier a pipeline makes: prestyled when it can, raw otherwise. */
export const tierFor = (primary: Primary): TileService.Tier => (primary === "xyz" ? "raw" : "prestyled")

export const pipeline = (choice: Choice, onEvent: (e: Compose.Event) => void) => {
  const primary: Backend.TileBackend<never> = primaries[choice.primary]()
  const resilient = primary.pipe(Compose.withOutage(choice.outage), Compose.withRetry({ times: 2, base: 40 }))
  // the fallback makes every tier, so the chain does too. The live server needs the dev server, so a static
  // build (GitHub Pages) and the live primary itself fall back to the FlatGeobuf file
  const chain = resilient.pipe(Compose.withFallback(choice.primary === "live" || !dev ? primaries.flatgeobuf() : live()))
  const shared = chain.pipe(Compose.withDedup)
  const cached: Backend.TileBackend<TileService.Tier, "mvt", TileCache.TileCache> = choice.cache ? shared.pipe(Compose.withCache) : shared
  return cached.pipe(Compose.observe(onEvent))
}
