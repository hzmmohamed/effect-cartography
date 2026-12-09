/**
 * Where `withCache` keeps tiles: an Effect service, so the store is a Layer
 * choice, not a code change. `memory` for Node and tests, `cacheStorage` (the
 * browser's Cache API, which survives reloads) for pages.
 *
 * A cache never fails a tile: store errors read as misses and failed writes
 * are dropped.
 */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"

export interface Entry {
  readonly bytes: Uint8Array
  readonly layers: Readonly<Record<string, number>>
  /** The backend that made the bytes. */
  readonly servedBy: string
}

export class TileCache extends Context.Service<TileCache, {
  readonly name: string
  readonly get: (key: string) => Effect.Effect<Entry | undefined>
  readonly set: (key: string, entry: Entry) => Effect.Effect<void>
  readonly clear: Effect.Effect<void>
}>()("stagemap/TileCache") {}

/** In memory, least recently used out first. */
export const memoryStore = (capacity = 4096): TileCache["Service"] => {
  const entries = new Map<string, Entry>()
  return {
    name: "memory",
    get: (key) =>
      Effect.sync(() => {
        const e = entries.get(key)
        if (e) {
          entries.delete(key) // re-insert: Map order is the recency order
          entries.set(key, e)
        }
        return e
      }),
    set: (key, entry) =>
      Effect.sync(() => {
        entries.delete(key)
        entries.set(key, entry)
        if (entries.size > capacity) entries.delete(entries.keys().next().value!)
      }),
    clear: Effect.sync(() => entries.clear())
  }
}

export const memory = (capacity?: number): Layer.Layer<TileCache> => Layer.sync(TileCache)(() => memoryStore(capacity))

/** The Cache API needs URLs as keys; this origin is never fetched. */
const keyUrl = (key: string) => `https://tiles.stagemap.invalid/${encodeURIComponent(key)}`

/**
 * The browser's Cache API under `name`. Where `caches` doesn't exist (Node, an
 * insecure origin) it falls back to `memory`.
 */
export const cacheStorageStore = (name = "stagemap-tiles"): TileCache["Service"] => {
  if (typeof caches === "undefined") return memoryStore()
  let opened: Promise<Cache> | undefined
  const open = () => (opened ??= caches.open(name))
  return {
    name: `Cache API (${name})`,
    get: (key) =>
      Effect.promise(async () => {
        const res = await (await open()).match(keyUrl(key))
        if (!res) return undefined
        return {
          bytes: new Uint8Array(await res.arrayBuffer()),
          layers: JSON.parse(res.headers.get("x-tile-layers") ?? "{}") as Record<string, number>,
          servedBy: res.headers.get("x-served-by") ?? "?"
        }
      }).pipe(Effect.catchCause(() => Effect.succeed(undefined))),
    set: (key, entry) =>
      Effect.promise(async () => {
        const headers = { "content-type": "application/x-protobuf", "x-tile-layers": JSON.stringify(entry.layers), "x-served-by": entry.servedBy }
        await (await open()).put(keyUrl(key), new Response(entry.bytes.slice().buffer, { headers }))
      }).pipe(Effect.catchCause(() => Effect.void)),
    clear: Effect.promise(async () => {
      opened = undefined
      await caches.delete(name)
    }).pipe(Effect.catchCause(() => Effect.void))
  }
}

export const cacheStorage = (name?: string): Layer.Layer<TileCache> => Layer.sync(TileCache)(() => cacheStorageStore(name))
