/**
 * Picking on a server, two ways, behind one connect-style handler:
 *
 * - `GET <base>/at?lng&lat&zoom&dataset&tier[&layers][&state]` answers one pick
 *   from a spatial index (`flatbush`, one per vector tile, built from the same
 *   tiles the map draws, so clusters match). It tests the exact geometry at
 *   the exact zoom, so it is the most precise implementation, and it is meant
 *   for clicks on data too big to ship. For hover it is weak by design: every
 *   pointer position (and the state visibility reads) crosses the network,
 *   and a round trip per move is the latency floor.
 * - `GET <base>/tiles/<z>/<x>/<y>@<level>?dataset&tier` serves pick tiles for
 *   the worker to look up. They depend only on data and style, so the
 *   response is `public, immutable`, with the cache key as its ETag: one tile
 *   serves every user.
 *
 * Typed structurally (like `@stagemap/tiles`' `Server.handler`), so it needs no
 * Node types and mounts in Vite, Express or `node:http`.
 */
import { type Server as TileServer, TileService } from "@stagemap/tiles"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import Flatbush from "flatbush"
import { bbox, decode, evaluate, frame, hits, type PickFeature, tilePosition } from "./Features.ts"
import { PickError, PickService, type Picked, type Query } from "./PickService.ts"
import * as PickTile from "./PickTile.ts"
import type { Spec } from "./Spec.ts"

export interface Options extends PickTile.Options {
  readonly catalog: TileService.Catalog
  readonly spec: Spec
  /** Indexes and pick tiles kept in memory. Default 256 each. */
  readonly cacheSize?: number
}

interface TileIndex {
  readonly features: ReadonlyArray<PickFeature>
  readonly index: Flatbush | undefined
  /** Upper bound of any feature's reach, in tile pixels, anywhere in [z, z + 1). */
  readonly margin: number
}

const lru = <V>(size: number) => {
  const m = new Map<string, V>()
  return {
    get: (k: string) => {
      const v = m.get(k)
      if (v !== undefined) {
        m.delete(k)
        m.set(k, v)
      }
      return v
    },
    set: (k: string, v: V) => {
      m.set(k, v)
      if (m.size > size) m.delete(m.keys().next().value!)
    }
  }
}

/** The pick engine behind the handler, usable on its own (tests, benchmarks). */
export const engine = (options: Options) => {
  const { spec } = options
  const maxTileZoom = options.maxTileZoom ?? 14
  const indexes = lru<TileIndex>(options.cacheSize ?? 256)
  const tiles = lru<PickTile.Made>(options.cacheSize ?? 256)
  const service = TileService.local(options.catalog)

  const vectorTiles = (dataset: string, tier: TileService.Tier, z: number, x: number, y: number) => {
    const at = frame(z, x, y, maxTileZoom)
    const ids = Object.entries(options.tilesets)
      .filter(([, ls]) => ls.some((l) => spec.layers.some((pl) => pl.source === l)))
      .map(([id]) => id)
    const bytes = ids.map((source) => options.catalog(dataset).getTile({ source, tier, ...at.source }).bytes)
    return { at, bytes }
  }

  const indexFor = (dataset: string, tier: TileService.Tier, z: number, x: number, y: number): TileIndex => {
    const k = `${tier}/${dataset}/${z}/${x}/${y}`
    let i = indexes.get(k)
    if (i) return i
    const { at, bytes } = vectorTiles(dataset, tier, z, x, y)
    const features = decode(spec, bytes, at, 512, z)
    let margin = 0
    for (const f of features) {
      const layer = spec.layers[f.layer]!
      margin = Math.max(margin, Number(evaluate(layer.reach, z, f.properties)), Number(evaluate(layer.reach, z + 1, f.properties)))
    }
    let index: Flatbush | undefined
    if (features.length) {
      index = new Flatbush(features.length)
      for (const f of features) index.add(...bbox(f))
      index.finish()
    }
    indexes.set(k, i = { features, index, margin })
    return i
  }

  const at = (
    dataset: string,
    tier: TileService.Tier,
    query: Query,
    state: Readonly<Record<string, unknown>>
  ): Picked | undefined => {
    const z = Math.floor(query.zoom)
    const t = tilePosition(query.point.lng, query.point.lat, z)
    const x = Math.floor(t.x), y = Math.floor(t.y)
    const px = (t.x - x) * 512, py = (t.y - y) * 512
    const scale = 2 ** (query.zoom - z) // screen pixels per tile pixel
    const only = query.layers && new Set(query.layers)
    // the best hit so far: higher layer wins, then this tile over a neighbour, then the later feature
    let best: { rank: number; f: PickFeature } | undefined
    const search = (dx: number, dy: number) => {
      const { features, index, margin } = indexFor(dataset, tier, z, x + dx, y + dy)
      if (!index) return
      const qx = px - dx * 512, qy = py - dy * 512
      for (const fi of index.search(qx - margin, qy - margin, qx + margin, qy + margin)) {
        const f = features[fi]!
        const rank = f.layer * 1e9 + (dx || dy ? 0 : 5e8) + fi
        if (best && rank <= best.rank) continue
        const layer = spec.layers[f.layer]!
        if (only && !only.has(layer.id)) continue
        if (!hits(f, qx, qy, Number(evaluate(layer.reach, query.zoom, f.properties)) / scale)) continue
        if (layer.visible) {
          const columns: Record<string, unknown> = {}
          for (const c of layer.columns) columns[c.name] = evaluate(c.node, query.zoom, f.properties)
          if (!evaluate(layer.visible, query.zoom, columns, state)) continue
        }
        best = { rank, f }
      }
      return margin
    }
    const margin = search(0, 0) ?? indexFor(dataset, tier, z, x, y).margin
    // a feature wider than the tiles' buffer can reach in from a neighbour without being in this tile
    if (margin > (options.bufferPx ?? 8)) {
      const n = 2 ** z
      for (const dy of [-1, 0, 1]) {
        for (const dx of [-1, 0, 1]) {
          if (!(dx || dy) || x + dx < 0 || y + dy < 0 || x + dx >= n || y + dy >= n) continue
          const nx = dx < 0 ? px : dx > 0 ? 512 - px : 0
          const ny = dy < 0 ? py : dy > 0 ? 512 - py : 0
          if (nx <= margin && ny <= margin) search(dx, dy)
        }
      }
    }
    if (!best) return undefined
    const layer = spec.layers[best.f.layer]!
    return { layer: layer.id, source: layer.source, id: best.f.id, properties: best.f.properties }
  }

  const tile = async (r: PickTile.Request): Promise<PickTile.Made> => {
    const k = PickTile.key(spec, r)
    const hit = tiles.get(k)
    if (hit) return hit
    const made = await Effect.runPromise(PickTile.make(spec, options, r).pipe(Effect.provide(service)))
    tiles.set(k, made)
    return made
  }

  return { at, tile }
}

const tier = (q: URLSearchParams): TileService.Tier | undefined => {
  const t = q.get("tier")
  return t === "raw" || t === "derived" || t === "prestyled" ? t : undefined
}

export const handler = (options: Options) => {
  const e = engine(options)
  return (req: TileServer.Request, res: TileServer.Response, next?: (err?: unknown) => void): void => {
    const url = new URL(req.url ?? "", "http://x")
    const q = url.searchParams
    const t = tier(q)
    const dataset = q.get("dataset") ?? ""
    const fail = (status: number, message: string) => {
      res.statusCode = status
      res.setHeader("content-type", "text/plain")
      res.end(message)
    }
    if (req.method && req.method !== "GET") return next ? next() : fail(405, "GET only")
    if (url.pathname === "/at" && t) {
      const t0 = performance.now()
      try {
        const layers = q.get("layers")
        const picked = e.at(dataset, t, {
          point: { lng: Number(q.get("lng")), lat: Number(q.get("lat")) },
          zoom: Number(q.get("zoom")),
          layers: layers ? layers.split(",") : undefined
        }, JSON.parse(q.get("state") ?? "{}") as Record<string, unknown>)
        res.statusCode = 200
        res.setHeader("content-type", "application/json")
        res.setHeader("cache-control", "no-store")
        res.setHeader("x-pick-ms", (performance.now() - t0).toFixed(3))
        res.end(JSON.stringify(picked ?? null))
      } catch (err) {
        fail(500, String(err))
      }
      return
    }
    const m = /^\/tiles\/(\d+)\/(\d+)\/(\d+)@([\d.]+)$/.exec(url.pathname)
    if (m && t) {
      const r: PickTile.Request = { dataset, tier: t, z: +m[1]!, x: +m[2]!, y: +m[3]!, level: +m[4]! }
      e.tile(r).then((made) => {
        if (res.writableEnded) return
        res.statusCode = 200
        res.setHeader("content-type", "application/octet-stream") // gzip inside; the client gunzips, so bytes are counted as sent
        res.setHeader("cache-control", "public, max-age=86400, immutable")
        res.setHeader("etag", `"${made.key}"`)
        res.setHeader("x-pick-ms", made.ms.toFixed(3))
        res.end(made.bytes)
      }, (err: unknown) => fail(500, String(err)))
      return
    }
    if (next) return next()
    fail(404, "pick routes: /at?lng&lat&zoom&dataset&tier, /tiles/<z>/<x>/<y>@<level>?dataset&tier")
  }
}

// ── page side ────────────────────────────────────────────────────────────────

/** `/pick/tiles/14/9758/6748@14.25?tier=prestyled&dataset=50000` */
export const tileUrl = (base: string, r: PickTile.Request): string =>
  `${base}/tiles/${r.z}/${r.x}/${r.y}@${r.level}?tier=${r.tier}&dataset=${encodeURIComponent(r.dataset)}`

/** A loader for `Lookup`: fetch pick tiles the server made, aborting with the signal. */
export const loader = (base: string, fetchImpl: typeof fetch = (...a) => fetch(...a)) =>
async (r: PickTile.Request, signal: AbortSignal): Promise<Uint8Array> => {
  const res = await fetchImpl(tileUrl(base, r), { signal })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
  return new Uint8Array(await res.arrayBuffer())
}

/** A `PickService` that asks the server for every pick, sending the pointer and the state visibility reads. */
export const layer = (
  base: string,
  options: { readonly dataset: string; readonly tier: TileService.Tier; readonly fetch?: typeof fetch }
): Layer.Layer<PickService> => {
  const state: Record<string, unknown> = {}
  const fetchImpl = options.fetch ?? ((...a) => fetch(...a))
  return Layer.succeed(PickService)({
    egress: "every pointer position",
    pick: (query: Query) =>
      Effect.tryPromise({
        try: async (signal) => {
          const q = new URLSearchParams({
            lng: String(query.point.lng),
            lat: String(query.point.lat),
            zoom: String(query.zoom),
            dataset: options.dataset,
            tier: options.tier,
            state: JSON.stringify(state)
          })
          if (query.layers) q.set("layers", query.layers.join(","))
          const res = await fetchImpl(`${base}/at?${q}`, { signal })
          if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
          return Option.fromNullishOr((await res.json()) as Picked | null)
        },
        catch: (e) => new PickError({ reason: e instanceof Error ? e.message : String(e) })
      }),
    setState: (name: string, value: unknown) => {
      state[name] = value
    },
    viewport: () => {}
  })
}
