/**
 * One service, three placements. The map asks a `TileService` for a tile; a
 * Layer decides whether the tile is cut on this thread (`local`), in a Web
 * Worker (`Worker.layer`) or by a server (`Http.layer`). Interrupting the
 * request (MapLibre aborts tiles that scrolled away) interrupts the Effect, and
 * each transport turns that into its own cancel: a message to the worker, an
 * aborted `fetch`.
 */
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type { Tiler } from "./Tiler.ts"

/**
 * How much work the tile maker does:
 * - `raw`: features as they are; derivations run on the client, no clusters;
 * - `derived`: named derivations and clustering done where tiles are made;
 * - `prestyled`: also the feature-only parts of the style (a `Split` plan),
 *   with fields the client no longer reads left out.
 */
export type Tier = "raw" | "derived" | "prestyled"
export const tiers: ReadonlyArray<Tier> = ["raw", "derived", "prestyled"]

export interface TileRequest {
  /** Which data: an opaque key the catalog understands (the demo uses the stop count). */
  readonly dataset: string
  /** The tileset: a source id; cluster layers ride in their points' tileset. */
  readonly source: string
  readonly z: number
  readonly x: number
  readonly y: number
  readonly tier: Tier
}

export interface Tile {
  /** A Mapbox Vector Tile (protobuf), uncompressed. */
  readonly bytes: Uint8Array
  /** Feature count per tile layer. */
  readonly layers: Readonly<Record<string, number>>
  /** Time to cut and encode it, where it was made. */
  readonly ms: number
}

export class TileError extends Data.TaggedError("TileError")<{
  readonly request: TileRequest
  readonly reason: string
}> {}

export class TileService extends Context.Service<TileService, {
  readonly getTile: (request: TileRequest) => Effect.Effect<Tile, TileError>
}>()("stagemap/TileService") {}

export const getTile = (request: TileRequest): Effect.Effect<Tile, TileError, TileService> =>
  Effect.gen(function*() {
    const service = yield* TileService
    return yield* service.getTile(request)
  })

/** Dataset key → tiler. Build tilers lazily and keep them: indexing is the expensive part. */
export type Catalog = (dataset: string) => Tiler

/** Memoise a catalog per dataset key. */
export const cached = (make: Catalog): Catalog => {
  const tilers = new Map<string, Tiler>()
  return (dataset) => {
    let t = tilers.get(dataset)
    if (!t) tilers.set(dataset, t = make(dataset))
    return t
  }
}

/** Cut a tile synchronously, as a typed failure rather than a throw. */
export const cut = (catalog: Catalog, request: TileRequest): Effect.Effect<Tile, TileError> =>
  Effect.try({
    try: () => catalog(request.dataset).getTile(request),
    catch: (e) => new TileError({ request, reason: e instanceof Error ? e.message : String(e) })
  })

/** Same thread: for tests, Node, and the "main thread" placement in the demo. */
export const local = (catalog: Catalog): Layer.Layer<TileService> =>
  Layer.succeed(TileService)({ getTile: (request) => cut(catalog, request) })

/** `stagemap://stops/12/2411/1714?tier=prestyled&dataset=10000` ⇄ request. */
export const toUrl = (scheme: string, r: TileRequest, extra = ""): string =>
  `${scheme}://${r.source}/${r.z}/${r.x}/${r.y}?tier=${r.tier}&dataset=${encodeURIComponent(r.dataset)}${extra}`

export const parseUrl = (url: string): TileRequest | undefined => {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/]+)\/(\d+)\/(\d+)\/(\d+)(?:\.pbf)?\?(.*)$/i.exec(url) ??
    /\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\.pbf\?(.*)$/.exec(url)
  if (!m) return undefined
  const q = new URLSearchParams(m[5])
  const tier = q.get("tier")
  if (tier !== "raw" && tier !== "derived" && tier !== "prestyled") return undefined
  return { source: decodeURIComponent(m[1]!), z: +m[2]!, x: +m[3]!, y: +m[4]!, tier, dataset: q.get("dataset") ?? "" }
}
