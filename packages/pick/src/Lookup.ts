/**
 * The lookup engine: keeps decoded pick tiles and answers "what is at this
 * point". Plain promises and no DOM, so it runs in a Web Worker (see
 * `Worker.serve`), in Node for tests, or anywhere else.
 *
 * Tiles come from a `load` function (make them here, or fetch them made), are
 * decoded once and kept in a small LRU cache. A pick whose tile is still
 * loading waits for it; if every pick waiting for a tile is cancelled and no
 * viewport prefetch wants it, its load is aborted.
 *
 * Visibility is evaluated here, per candidate, with the state the page last
 * sent: a tile never changes when state does. Status (hover, selection) is not
 * sent, so a `visibleWhen` that reads status sees the initial status.
 */
import { evaluate } from "./Features.ts"
import type { Picked, Query, Viewport } from "./PickService.ts"
import * as PickTile from "./PickTile.ts"
import { gunzip, type Unpacked, unpack } from "./Raster.ts"
import type { Spec } from "./Spec.ts"

export type Loader = (request: PickTile.Request, signal: AbortSignal) => Promise<Uint8Array>

export interface TileEvent {
  readonly key: string
  /** Gzipped bytes as loaded. */
  readonly bytes: number
  /** Time to load (make or fetch) the gzipped tile. */
  readonly loadMs: number
  /** Time to gunzip and unpack it here. */
  readonly decodeMs: number
  readonly features: number
  readonly truncated: number
  readonly prefetch: boolean
}

export interface Options {
  readonly spec: Spec
  readonly dataset: string
  readonly tier: PickTile.Request["tier"]
  readonly load: Loader
  readonly onTile?: (event: TileEvent) => void
  /** Decoded tiles kept. Default 96. */
  readonly cacheSize?: number
  /** Most tiles a viewport prefetches. Default 24. */
  readonly prefetchLimit?: number
}

export interface Stats {
  picks: number
  /** Picks cancelled by the page before they answered. */
  cancelled: number
  /** Tile loads aborted because nothing wanted them any more. */
  aborted: number
  tiles: number
}

export interface Engine {
  pick(query: Query, signal?: AbortSignal): Promise<Picked | undefined>
  setState(name: string, value: unknown): void
  viewport(viewport: Viewport): void
  readonly stats: Stats
}

interface Entry {
  readonly controller: AbortController
  readonly promise: Promise<Unpacked>
  tile: Unpacked | undefined
  waiters: number
  pinned: boolean
}

export class Aborted extends Error {
  constructor() {
    super("aborted")
  }
}

export const make = (options: Options): Engine => {
  const { spec } = options
  const cacheSize = options.cacheSize ?? 96
  const entries = new Map<string, Entry>() // insertion order = LRU order for finished tiles
  const state: Record<string, unknown> = {}
  const stats: Stats = { picks: 0, cancelled: 0, aborted: 0, tiles: 0 }

  const release = (k: string, e: Entry) => {
    if (e.tile || e.waiters > 0 || e.pinned) return
    entries.delete(k)
    stats.aborted++
    e.controller.abort()
  }

  const evict = () => {
    for (const [k, e] of entries) {
      if (entries.size <= cacheSize) break
      if (e.tile) entries.delete(k)
    }
  }

  const load = (r: PickTile.Request, prefetch: boolean): [string, Entry] => {
    const k = PickTile.key(spec, r)
    const hit = entries.get(k)
    if (hit) {
      if (hit.tile) {
        entries.delete(k) // refresh LRU position
        entries.set(k, hit)
      }
      return [k, hit]
    }
    const controller = new AbortController()
    const t0 = performance.now()
    const entry: Entry = {
      controller,
      tile: undefined,
      waiters: 0,
      pinned: prefetch,
      promise: options.load(r, controller.signal).then(async (bytes) => {
        const t1 = performance.now()
        const tile = unpack(await gunzip(bytes))
        const ids = tile.header.layers
        if (ids.length !== spec.layers.length || ids.some((id, i) => id !== spec.layers[i]!.id)) {
          throw new Error(`pick tile ${k} was made for layers ${ids.join(",")}`)
        }
        entry.tile = tile
        stats.tiles++
        options.onTile?.({
          key: k,
          bytes: bytes.byteLength,
          loadMs: t1 - t0,
          decodeMs: performance.now() - t1,
          features: tile.features.length,
          truncated: tile.raster.truncated,
          prefetch
        })
        evict()
        return tile
      })
    }
    entry.promise.catch(() => {
      if (entries.get(k) === entry) entries.delete(k)
    })
    entries.set(k, entry)
    return [k, entry]
  }

  /** Wait for a tile on behalf of one pick; cancelling the pick may abort the load. */
  const await_ = (k: string, e: Entry, signal: AbortSignal | undefined): Promise<Unpacked> => {
    if (e.tile) return Promise.resolve(e.tile)
    if (signal?.aborted) return Promise.reject(new Aborted())
    e.waiters++
    return new Promise<Unpacked>((resolve, reject) => {
      const onAbort = () => {
        e.waiters--
        release(k, e)
        reject(new Aborted())
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      e.promise.then(
        (t) => {
          signal?.removeEventListener("abort", onAbort)
          e.waiters--
          resolve(t)
        },
        (err) => {
          signal?.removeEventListener("abort", onAbort)
          e.waiters--
          reject(err)
        }
      )
    })
  }

  const lookup = (tile: Unpacked, px: number, py: number, query: Query): Picked | undefined => {
    const { size, pixels, stacks } = tile.raster
    const x = Math.floor(px), y = Math.floor(py)
    if (x < 0 || y < 0 || x >= size || y >= size) return undefined
    const only = query.layers && new Set(query.layers)
    for (const fi of stacks[pixels[y * size + x]!]!) {
      const f = tile.features[fi]!
      const layer = spec.layers[f.layer]!
      if (only && !only.has(layer.id)) continue
      const columns: Record<string, unknown> = {}
      layer.columns.forEach((c, i) => (columns[c.name] = f.columns[i]))
      if (layer.visible && !evaluate(layer.visible, query.zoom, columns, state)) continue
      // report columns that are plain fields under their own names
      const properties: Record<string, unknown> = layer.idField ? { [layer.idField]: f.id } : {}
      layer.columns.forEach((c, i) => {
        if (c.node._tag === "Get") properties[c.node.field] = f.columns[i]
      })
      return { layer: layer.id, source: layer.source, id: f.id, properties }
    }
    return undefined
  }

  return {
    stats,
    async pick(query, signal) {
      stats.picks++
      const at = PickTile.locate(options.dataset, options.tier, query.point.lng, query.point.lat, query.zoom)
      const [k, e] = load(at.request, false)
      try {
        const tile = await await_(k, e, signal)
        return lookup(tile, at.px, at.py, query)
      } catch (err) {
        if (err instanceof Aborted) stats.cancelled++
        throw err
      }
    },
    setState(name, value) {
      state[name] = value
    },
    viewport(v) {
      const wanted = PickTile.covering(options.dataset, options.tier, v.bounds, v.zoom).slice(0, options.prefetchLimit ?? 24)
      const keys = new Set(wanted.map((r) => PickTile.key(spec, r)))
      // stop prefetching tiles the camera left
      for (const [k, e] of [...entries]) {
        if (e.pinned && !keys.has(k)) {
          e.pinned = false
          release(k, e)
        }
      }
      for (const r of wanted) {
        const [, e] = load(r, true)
        if (!e.tile) e.pinned = true
      }
    }
  }
}
