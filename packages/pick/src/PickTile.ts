/**
 * Pick tiles: an id raster per tile, made from the same vector tiles the map
 * draws, by whichever `TileService` placement makes those (this thread, a Web
 * Worker, a server).
 *
 * **Zoom levels and tolerance.** A circle's radius and a line's width follow
 * zoom curves, while the geometry scales by 2^zoom, so one raster per integer
 * zoom would be up to 2× off by z + 0.99. Pick tiles are therefore made at
 * quarter levels: `level` is the pointer's zoom with its fractional part
 * rounded to 0, ¼, ½ or ¾ (never up into the next integer zoom, whose
 * clusters differ). The tile's data is that of `floor(level)`, as MapLibre
 * draws it, and the raster has one pixel per screen pixel at `level`. So:
 * - positions are exact to half a raster pixel (≤ 0.55 screen px, since the
 *   pointer's zoom is within ⅛ of the level);
 * - a reach (radius + stroke, half width) is evaluated at the level rather
 *   than the pointer's zoom: within ⅛ zoom, about ±9% of it plus the curve's
 *   slope over ⅛ zoom. For the demo's 3–9 px stops that is under 1 px.
 *
 * **Cache key.** A pick tile depends on the data (dataset key), the tier, the
 * tile and level, and the spec (its hash covers the layers' geometry, reach,
 * hard filter and column expressions). It does not depend on any user: state
 * and status are read at lookup, never baked in. So the key has no user or
 * state in it, and one tile can be cached by a CDN and shared by everyone.
 */
import { TileService } from "@stagemap/tiles"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import { bbox, decode, evaluate, type Frame, frame, type PickFeature, tilePosition } from "./Features.ts"
import { gzip, pack, rasterize, reaches } from "./Raster.ts"
import { sources, type Spec } from "./Spec.ts"

export interface Request {
  readonly dataset: string
  readonly tier: TileService.Tier
  readonly z: number
  readonly x: number
  readonly y: number
  /** z, z + 0.25, z + 0.5 or z + 0.75. */
  readonly level: number
}

export interface Options {
  /** Tileset id → the source ids (tile layers) it carries, as in `Vector.vectorize`. */
  readonly tilesets: Readonly<Record<string, ReadonlyArray<string>>>
  /** The tilesets' deepest zoom; deeper pick tiles are cut from it, as MapLibre overzooms. Default 14. */
  readonly maxTileZoom?: number
  /**
   * How far past its edge a vector tile carries features, in pixels of a
   * 512 px tile (the tiler's buffer: geojson-vt's 64 of 4096 is 8). A feature
   * whose reach is wider can cover this tile from a neighbour without being in
   * it, so when this tile's own features reach further than the buffer, the
   * eight neighbours are read too. Default 8.
   */
  readonly bufferPx?: number
}

/** The level a pointer at `zoom` reads: the fractional part rounded to a quarter, staying in the same integer zoom. */
export const levelFor = (zoom: number): number => {
  const z = Math.floor(zoom)
  return z + Math.min(3, Math.round((zoom - z) * 4)) / 4
}

/** Pixels across a pick tile at `level`: one per screen pixel. */
export const sizeAt = (level: number): number => Math.round(512 * 2 ** (level - Math.floor(level)))

/** The pick tile under a lng/lat at a map zoom, and the pointer's pixel in it. */
export const locate = (dataset: string, tier: TileService.Tier, lng: number, lat: number, zoom: number) => {
  const level = levelFor(zoom)
  const z = Math.floor(level)
  const t = tilePosition(lng, lat, z)
  const x = Math.floor(t.x), y = Math.floor(t.y)
  const size = sizeAt(level)
  const request: Request = { dataset, tier, z, x, y, level }
  return { request, px: (t.x - x) * size, py: (t.y - y) * size, size }
}

/** The tiles covering a lng/lat box at a map zoom: what a viewport prefetches. */
export const covering = (
  dataset: string,
  tier: TileService.Tier,
  bounds: { readonly west: number; readonly south: number; readonly east: number; readonly north: number },
  zoom: number
): Array<Request> => {
  const level = levelFor(zoom)
  const z = Math.floor(level)
  const a = tilePosition(bounds.west, bounds.north, z)
  const b = tilePosition(bounds.east, bounds.south, z)
  const n = 2 ** z
  const out: Array<Request> = []
  for (let y = Math.max(0, Math.floor(a.y)); y <= Math.min(n - 1, Math.floor(b.y)); y++) {
    for (let x = Math.max(0, Math.floor(a.x)); x <= Math.min(n - 1, Math.floor(b.x)); x++) out.push({ dataset, tier, z, x, y, level })
  }
  return out
}

/**
 * The cache key. Everything a tile depends on, nothing about who asked:
 * `pick/<spec hash>/<tier>/<dataset>/<z>/<x>/<y>@<level>`.
 */
export const key = (spec: Spec, r: Request): string => `pick/${spec.hash}/${r.tier}/${encodeURIComponent(r.dataset)}/${r.z}/${r.x}/${r.y}@${r.level}`

export interface Made {
  readonly key: string
  /** The gzipped pick tile. */
  readonly bytes: Uint8Array
  /** Before gzip (header JSON + run-length pixels). */
  readonly rawBytes: number
  readonly features: number
  readonly truncated: number
  /** Time to get the vector tiles, decode, rasterize and encode. */
  readonly ms: number
}

/** Tilesets the spec needs. */
const needed = (spec: Spec, options: Options) => {
  const want = new Set(sources(spec))
  return Object.entries(options.tilesets).filter(([, ls]) => ls.some((l) => want.has(l))).map(([id]) => id)
}

/** Make a pick tile from the vector tiles the current `TileService` placement provides. */
export const make = (spec: Spec, options: Options, r: Request): Effect.Effect<Made, TileService.TileError, TileService.TileService> =>
  Effect.gen(function*() {
    const t0 = performance.now()
    const maxTileZoom = options.maxTileZoom ?? 14
    const at = frame(r.z, r.x, r.y, maxTileZoom)
    const ids = needed(spec, options)
    const read = (f: Frame) =>
      Effect.forEach(ids, (source) => TileService.getTile({ dataset: r.dataset, source, tier: r.tier, ...f.source }), { concurrency: "unbounded" })
    const size = sizeAt(r.level)
    // one raster pixel per screen pixel at the level: reach is in raster pixels
    const own = decode(spec, (yield* read(at)).map((t) => t.bytes), at, size, r.level)
    const ownReach = reaches(spec, own, r.level, 1)
    let features = own, reach = ownReach
    const buffer = ((options.bufferPx ?? 8) * size) / 512
    if (Math.max(0, ...ownReach) > buffer) {
      const n = 2 ** r.z
      const around = [-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dx) => [dx, dy] as const))
        .filter(([dx, dy]) => (dx || dy) && r.x + dx >= 0 && r.x + dx < n && r.y + dy >= 0 && r.y + dy < n)
        .map(([dx, dy]) => [dx, dy, frame(r.z, r.x + dx, r.y + dy, maxTileZoom)] as const)
        // above the deepest zoom a neighbour may share this tile's ancestor: already read
        .filter(([, , f]) => f.source.x !== at.source.x || f.source.y !== at.source.y)
      const seen = new Set(own.map((f) => `${f.layer}/${f.id}`))
      const extra: Array<[PickFeature, number]> = []
      for (const [dx, dy, f] of around) {
        const fs = decode(spec, (yield* read(f)).map((t) => t.bytes), f, size, r.level, [dx, dy])
        const rs = reaches(spec, fs, r.level, 1)
        fs.forEach((g, i) => {
          const [x0, y0, x1, y1] = bbox(g)
          const k = `${g.layer}/${g.id}`
          if (seen.has(k) || x1 < -rs[i]! || y1 < -rs[i]! || x0 > size + rs[i]! || y0 > size + rs[i]!) return
          seen.add(k)
          extra.push([g, rs[i]!])
        })
      }
      // keep style order: a neighbour's feature goes after this tile's features of the same layer
      const merged = [...own.map((f, i) => [f, ownReach[i]!] as const), ...extra].map((e, i) => [e, i] as const)
        .sort(([[a], i], [[b], j]) => a.layer - b.layer || i - j)
      features = merged.map(([[f]]) => f)
      reach = merged.map(([[, rr]]) => rr)
    }
    // visibility classes: same layer, same column values
    const columns = features.map((f) => spec.layers[f.layer]!.columns.map((c) => evaluate(c.node, r.level, f.properties) ?? null))
    const classes = new Map<string, number>()
    const classOf = features.map((f, i) => {
      const k = `${f.layer}|${JSON.stringify(columns[i])}`
      let c = classes.get(k)
      if (c === undefined) classes.set(k, c = classes.size)
      return c
    })
    const raster = rasterize(features, reach, size, spec.depth, classOf)
    const packed = pack({
      v: 2,
      key: key(spec, r),
      z: r.z,
      x: r.x,
      y: r.y,
      level: r.level,
      layers: spec.layers.map((l) => l.id),
      features: features.map((f, i) => [f.layer, f.id, ...columns[i]!])
    }, raster)
    const bytes = yield* Effect.promise(() => gzip(packed))
    return { key: key(spec, r), bytes, rawBytes: packed.byteLength, features: features.length, truncated: raster.truncated, ms: performance.now() - t0 }
  })

/**
 * A loader for `Lookup` that makes pick tiles right here, from whatever
 * `TileService` placement `tiles` provides (`TileService.local(catalog)` inside
 * a worker: nothing leaves the device). Aborting the signal interrupts the
 * Effect, so a placement that fetches aborts its request.
 */
export const loader = (spec: Spec, options: Options, tiles: Layer.Layer<TileService.TileService>) =>
(r: Request, signal: AbortSignal): Promise<Uint8Array> =>
  Effect.runPromise(make(spec, options, r).pipe(Effect.provide(tiles)), { signal }).then((m) => m.bytes)
