/**
 * Tile backends: any tiling system behind the one `TileService`.
 *
 * A backend is a value that says what it stores and what it can make:
 *
 * - `storage`: where the tiles (or the features they are cut from) live: a
 *   tiler in memory, a tile server, a PMTiles archive, an XYZ endpoint, a
 *   FlatGeobuf file;
 * - `encoding`: what the bytes are (MVT, PNG, …), separate from storage, so a
 *   PMTiles archive of PNGs and one of MVTs are different types;
 * - `tiers`: which `Tier`s it can answer, in the type. A backend that tiles on
 *   the fly can make every tier; a prebuilt one (a PMTiles archive, a remote XYZ
 *   server) answers the one it was baked with, so asking it for `prestyled` is a
 *   compile error through `getTile`, and a typed `TierUnsupported` failure at
 *   run time through the untyped `TileService`.
 *
 * Backends compose (`Compose.ts`): `pmtiles.pipe(withCache, withFallback(live))`.
 * `layer` turns any MVT backend into the `TileService` the MapLibre bridge uses.
 */
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { type Pipeable, pipeArguments } from "effect/Pipeable"
import { path as httpPath } from "../Http.ts"
import { type Catalog, type Tier, type Tile, TileError, type TileRequest, TileService, tiers as allTiers } from "../TileService.ts"

/** What the tile bytes are. The `TileService` (and MapLibre's vector source) takes `"mvt"`. */
export type Encoding = "mvt" | "mlt" | "png" | "jpeg" | "webp" | "avif"

/** Where tiles come from. `composite` is a backend built by a combinator (fallback). */
export type Storage = "tiler" | "tile-server" | "pmtiles" | "xyz" | "flatgeobuf" | "cogp" | "composite"

/** How a tile was obtained: for readouts and tests, never part of a cache key. */
export interface Provenance {
  /** The backend whose bytes these are (for a cache hit: the one that made them). */
  readonly servedBy: string
  readonly cache: "hit" | "miss" | "off"
  /** Backends tried before `servedBy`, with why each failed. */
  readonly fellBack: ReadonlyArray<string>
  /** Attempts `servedBy` needed (retries + 1). */
  readonly attempts: number
  /** Answered by another caller's in-flight request (`withDedup`). */
  readonly shared: boolean
}

export interface Served extends Tile {
  readonly via: Provenance
}

export class BackendError extends Data.TaggedError("BackendError")<{
  readonly backend: string
  readonly request: TileRequest
  readonly reason: string
  /** Worth trying again (network, 5xx, a simulated outage); a corrupt archive or a style-version mismatch is not. */
  readonly retryable: boolean
}> {}

export class TierUnsupported extends Data.TaggedError("TierUnsupported")<{
  readonly backend: string
  readonly request: TileRequest
  readonly supported: ReadonlyArray<Tier>
}> {}

export type BackendFailure = BackendError | TierUnsupported

/**
 * A source of tiles. `T` is the union of tiers it can make, `Enc` the encoding of
 * its bytes, `R` the services it needs (a `TileCache` once cached).
 */
export interface TileBackend<in T extends Tier, out Enc extends Encoding = "mvt", out R = never> extends Pipeable {
  /**
   * Phantom: the tiers it makes. Contravariant, so a backend that makes more
   * tiers can stand in for one that makes fewer, and never the reverse: a
   * raw-only backend can't be widened to "every tier".
   */
  readonly "~tiers"?: (tier: T) => void
  readonly name: string
  readonly storage: Storage
  readonly encoding: Enc
  /** The same tiers, at run time. */
  readonly tiers: ReadonlyArray<Tier>
  /**
   * What the tiles' content depends on besides the request: the Split plan's
   * hash for a tiler, the baked version for an archive. Part of every cache
   * key; theme, app state and feature-state never are (they live on the client).
   */
  readonly version: string
  /** Untyped entry point: any tier, `TierUnsupported` when it isn't one of `tiers`. Use `getTile` for the typed one. */
  readonly getTile: (request: TileRequest) => Effect.Effect<Served, BackendFailure, R>
}

export type TiersOf<B> = B extends TileBackend<infer T, any, any> ? T : never
export type ServicesOf<B> = B extends TileBackend<any, any, infer R> ? R : never

const proto: Pipeable = {
  pipe() {
    return pipeArguments(this, arguments)
  }
} as Pipeable

/** Build a backend from its parts; the result is pipeable. Used by combinators: no checks added. */
export const build = <T extends Tier, Enc extends Encoding, R>(fields: {
  readonly name: string
  readonly storage: Storage
  readonly encoding: Enc
  readonly tiers: ReadonlyArray<Tier>
  readonly version: string
  readonly getTile: (request: TileRequest) => Effect.Effect<Served, BackendFailure, R>
}): TileBackend<T, Enc, R> => Object.assign(Object.create(proto), fields)

export const supports = (backend: { readonly tiers: ReadonlyArray<Tier> }, tier: Tier): boolean => backend.tiers.includes(tier)

/** Provenance of a tile made right now by `servedBy`. */
export const fresh = (servedBy: string): Provenance => ({ servedBy, cache: "off", fellBack: [], attempts: 1, shared: false })

/**
 * A backend from a function that makes tiles. Requests for a tier outside
 * `tiers` fail with `TierUnsupported` before `make` runs.
 */
export const make = <const T extends Tier, Enc extends Encoding = "mvt", R = never>(fields: {
  readonly name: string
  readonly storage: Storage
  readonly encoding: Enc
  readonly tiers: ReadonlyArray<T>
  readonly version: string
  readonly make: (request: TileRequest) => Effect.Effect<Tile, BackendError, R>
}): TileBackend<T, Enc, R> =>
  build<T, Enc, R>({
    ...fields,
    getTile: (request) =>
      (fields.tiers as ReadonlyArray<Tier>).includes(request.tier)
        ? Effect.map(fields.make(request), (tile): Served => ({ ...tile, via: fresh(fields.name) }))
        : Effect.fail(new TierUnsupported({ backend: fields.name, request, supported: fields.tiers }))
  })

/**
 * The typed entry point: the request's tier must be one the backend makes.
 *
 * ```ts
 * getTile(xyz, { ...at, tier: "prestyled" })   // type error: a remote XYZ server only has "raw"
 * ```
 */
export const getTile = <T extends Tier, Enc extends Encoding, R>(
  backend: TileBackend<T, Enc, R>,
  request: TileRequest & { readonly tier: NoInfer<T> }
): Effect.Effect<Served, BackendFailure, R> => backend.getTile(request)

const describe = (e: BackendFailure): string =>
  e._tag === "TierUnsupported"
    ? `${e.backend} has no "${e.request.tier}" tiles (it has: ${e.supported.join(", ")})`
    : `${e.backend}: ${e.reason}`

/**
 * Provide the `TileService` from an MVT backend. Its failures become the
 * service's `TileError` (the reason names the backend); its requirements (a
 * `TileCache`, say) become the Layer's.
 */
export const layer = <T extends Tier, R>(backend: TileBackend<T, "mvt", R>): Layer.Layer<TileService, never, R> =>
  Layer.effect(TileService)(Effect.map(Effect.context<R>(), (context) => ({
    getTile: (request: TileRequest) =>
      backend.getTile(request).pipe(
        Effect.provideContext(context),
        Effect.mapError((e) => new TileError({ request, reason: describe(e) }))
      )
  })))

// ── backends that make tiles on demand ───────────────────────────────────────

/**
 * The existing tiler (`Tiler` via a `Catalog`) as a backend: every tier, on
 * this thread. `version` should identify the plans it bakes (`planVersion`).
 */
export const tiler = (catalog: Catalog, options: { readonly version: string; readonly name?: string }): TileBackend<Tier> => {
  const name = options.name ?? "tiler"
  return make({
    name,
    storage: "tiler",
    encoding: "mvt",
    tiers: allTiers,
    version: options.version,
    make: (request) =>
      Effect.try({
        try: () => catalog(request.dataset).getTile(request),
        catch: (e) => new BackendError({ backend: name, request, reason: e instanceof Error ? e.message : String(e), retryable: false })
      })
  })
}

/** HTTP statuses worth retrying. */
export const retryableStatus = (status: number) => status === 408 || status === 429 || status >= 500

/**
 * The live tile server (`Server.handler`, mounted at `base`) as a backend:
 * every tier, over `fetch` with the Effect's AbortSignal.
 */
export const tileServer = (
  base: string,
  options: { readonly version: string; readonly name?: string; readonly fetch?: typeof fetch }
): TileBackend<Tier> => {
  const name = options.name ?? "tile server"
  const fetchImpl = options.fetch ?? ((...a) => fetch(...a))
  return make({
    name,
    storage: "tile-server",
    encoding: "mvt",
    tiers: allTiers,
    version: options.version,
    make: (request) =>
      Effect.tryPromise({
        try: async (signal): Promise<Tile> => {
          const t0 = performance.now()
          const res = await fetchImpl(httpPath(base, request), { signal })
          if (!res.ok) throw new HttpStatus(res.status, await res.text())
          return {
            bytes: new Uint8Array(await res.arrayBuffer()),
            layers: JSON.parse(res.headers.get("x-tile-layers") ?? "{}") as Record<string, number>,
            ms: performance.now() - t0
          }
        },
        catch: (e) => fetchFailure(name, request, e)
      })
  })
}

/** A non-2xx response, kept apart from network errors so retry can tell them apart. */
export class HttpStatus extends Error {
  readonly status: number
  constructor(status: number, body: string) {
    super(`HTTP ${status}${body ? `: ${body.slice(0, 200)}` : ""}`)
    this.status = status
  }
}

/** Network errors and retryable statuses may be retried; anything else is final. */
export const fetchFailure = (backend: string, request: TileRequest, e: unknown): BackendError =>
  new BackendError({
    backend,
    request,
    reason: e instanceof Error ? e.message : String(e),
    retryable: e instanceof HttpStatus ? retryableStatus(e.status) : true
  })

// ── content versions ────────────────────────────────────────────────────────

/** FNV-1a over two seeds: 16 hex digits. Deterministic across processes; detects drift, not tampering. */
export const hash = (s: string): string => {
  let a = 0x811c9dc5, b = 0x01000193 ^ 0x5bd1e995
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul(b ^ c, 0x01000193 + 2)
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0")
}

/** The version of tiles cut with these plans: a hash of their JSON. A theme change doesn't change it (themes aren't in plans). */
export const planVersion = (plans: unknown): string => hash(JSON.stringify(plans))
