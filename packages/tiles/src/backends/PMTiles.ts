/**
 * PMTiles: a whole tileset in one file, read with HTTP range requests, so
 * static hosting (a CDN, `vite build` output) serves tiles with no tile server.
 *
 * An archive is baked for one tier, and for `prestyled` for one style version:
 * the Split plan's hash, stored in the archive's metadata as
 * `stagemap.version`. The backend checks it on open and fails (not retryably)
 * when the client's plan differs, so `withFallback(live)` serves a style the
 * archive wasn't baked for. The theme isn't part of the version: baked colours
 * are theme names, resolved on the client.
 *
 * `write` makes archives (spec v3; root directory plus leaf directories when
 * needed; tiles optionally gzipped). It runs anywhere with `CompressionStream`.
 */
import { VectorTile } from "@mapbox/vector-tile"
import * as Effect from "effect/Effect"
import { type Header, PMTiles, type RangeResponse, type Source, TileType, zxyToTileId } from "pmtiles"
import { PbfReader } from "pbf"
import type { Tier, Tile, TileRequest } from "../TileService.ts"
import { BackendError, type Encoding, fetchFailure, HttpStatus, make as makeBackend, type TileBackend } from "./Backend.ts"

/** The metadata stagemap writes next to `vector_layers`. */
export interface StagemapMetadata {
  readonly tier: Tier
  /** For tiers that bake a plan: its hash (`Backend.planVersion`). */
  readonly version: string
  readonly dataset: string
  readonly source: string
}

const encodingOf: Record<number, Encoding | undefined> = {
  [TileType.Mvt]: "mvt",
  [TileType.Mlt]: "mlt",
  [TileType.Png]: "png",
  [TileType.Jpeg]: "jpeg",
  [TileType.Webp]: "webp",
  [TileType.Avif]: "avif"
}
const tileTypeOf: Record<Encoding, TileType> = { mvt: TileType.Mvt, mlt: TileType.Mlt, png: TileType.Png, jpeg: TileType.Jpeg, webp: TileType.Webp, avif: TileType.Avif }

/** Range reads over `fetch` (a custom one in tests and benchmarks); tolerates servers that ignore `Range`. */
export class RangeSource implements Source {
  readonly url: string
  readonly fetchImpl: typeof fetch
  constructor(url: string, fetchImpl: typeof fetch = (...a) => fetch(...a)) {
    this.url = url
    this.fetchImpl = fetchImpl
  }
  getKey() {
    return this.url
  }
  async getBytes(offset: number, length: number, signal?: AbortSignal): Promise<RangeResponse> {
    const res = await this.fetchImpl(this.url, { signal, headers: { range: `bytes=${offset}-${offset + length - 1}` } })
    if (res.status === 416 && offset === 0) return { data: new ArrayBuffer(0) }
    if (!res.ok) throw new HttpStatus(res.status, "")
    const data = await res.arrayBuffer()
    // 200 instead of 206: the server sent everything
    return { data: res.status === 200 ? data.slice(offset, offset + length) : data, etag: res.headers.get("etag") ?? undefined }
  }
}

export interface Options<T extends Tier, Enc extends Encoding> {
  readonly name?: string
  /** The archive holding a tileset of a dataset. */
  readonly url: (r: { readonly dataset: string; readonly source: string }) => string
  /** The tier the archives were baked with: the only one this backend answers. */
  readonly tier: T
  /** Expected encoding; checked against the archive header. Default `"mvt"`. */
  readonly encoding?: Enc
  /** Expected `stagemap.version` (the client's plan hash). Omit to accept any archive. */
  readonly version?: string
  readonly fetch?: typeof fetch
}

interface Opened {
  readonly archive: PMTiles
  readonly header: Header
}

/** Count features per layer, as the other backends report them. Layer headers only; features stay encoded. */
export const layersOf = (bytes: Uint8Array): Record<string, number> => {
  if (bytes.byteLength === 0) return {}
  const tile = new VectorTile(new PbfReader(bytes))
  return Object.fromEntries(Object.entries(tile.layers).map(([k, l]) => [k, l.length]))
}

export const make = <const T extends Tier, const Enc extends Encoding = "mvt">(options: Options<T, Enc>): TileBackend<T, Enc> => {
  const name = options.name ?? "pmtiles"
  const encoding = (options.encoding ?? "mvt") as Enc
  const archives = new Map<string, Promise<Opened>>()

  /** Open once per URL: header, root directory and metadata, checked. A failed open is forgotten so a retry reopens. */
  const open = (url: string): Promise<Opened> => {
    let p = archives.get(url)
    if (!p) {
      p = (async () => {
        const archive = new PMTiles(new RangeSource(url, options.fetch))
        const header = await archive.getHeader()
        const found = encodingOf[header.tileType] ?? "unknown"
        if (found !== encoding) throw new Final(`archive holds ${found} tiles, expected ${encoding}`)
        const meta = ((await archive.getMetadata()) ?? {}) as { stagemap?: Partial<StagemapMetadata> }
        if (meta.stagemap?.tier && meta.stagemap.tier !== options.tier) {
          throw new Final(`archive was baked as "${meta.stagemap.tier}", expected "${options.tier}"`)
        }
        if (options.version !== undefined && meta.stagemap?.version !== options.version) {
          throw new Final(`archive baked for style version ${meta.stagemap?.version ?? "?"}, the client has ${options.version}`)
        }
        return { archive, header }
      })()
      archives.set(url, p)
      p.catch(() => archives.delete(url))
    }
    return p
  }

  return makeBackend({
    name,
    storage: "pmtiles",
    encoding,
    tiers: [options.tier],
    version: `pmtiles:${options.version ?? "any"}`,
    make: (request: TileRequest) =>
      Effect.tryPromise({
        try: async (signal): Promise<Tile> => {
          const t0 = performance.now()
          const { archive, header } = await open(options.url(request))
          // outside the archive's zooms, or a tile with no features: an empty tile, as a tile server would send
          if (request.z < header.minZoom || request.z > header.maxZoom) return { bytes: new Uint8Array(0), layers: {}, ms: 0 }
          const res = await archive.getZxy(request.z, request.x, request.y, signal)
          const bytes = res ? new Uint8Array(res.data) : new Uint8Array(0)
          return { bytes, layers: encoding === "mvt" ? layersOf(bytes) : {}, ms: performance.now() - t0 }
        },
        catch: (e) =>
          e instanceof Final
            ? new BackendError({ backend: name, request, reason: e.message, retryable: false })
            : fetchFailure(name, request, e)
      })
  })
}

/** A failure retrying can't fix (wrong encoding or version). */
class Final extends Error {}

// ── writing ─────────────────────────────────────────────────────────────────

export interface WriteTile {
  readonly z: number
  readonly x: number
  readonly y: number
  readonly bytes: Uint8Array
}

export interface WriteOptions {
  readonly encoding?: Encoding
  /** Gzip each tile (readers decompress; browsers with `DecompressionStream`). Default true. */
  readonly gzip?: boolean
  /** `[west, south, east, north]` */
  readonly bounds: readonly [number, number, number, number]
  readonly center?: readonly [number, number, number]
  /** JSON metadata: `vector_layers`, `stagemap`, … */
  readonly metadata: Readonly<Record<string, unknown>>
}

const gzip = async (bytes: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await new Response(new Blob([bytes.slice()]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer())

interface Entry {
  readonly tileId: number
  readonly offset: number
  readonly length: number
  readonly runLength: number
}

const varint = (out: Array<number>, n: number) => {
  while (n >= 0x80) {
    out.push((n % 0x80) | 0x80)
    n = Math.floor(n / 0x80)
  }
  out.push(n)
}

/** The v3 directory encoding: deltas of tile ids, run lengths, lengths, offsets (0 = contiguous with the previous entry). */
const directory = (entries: ReadonlyArray<Entry>): Uint8Array => {
  const out: Array<number> = []
  varint(out, entries.length)
  let last = 0
  for (const e of entries) varint(out, e.tileId - last), (last = e.tileId)
  for (const e of entries) varint(out, e.runLength)
  for (const e of entries) varint(out, e.length)
  entries.forEach((e, i) => {
    const prev = entries[i - 1]
    varint(out, i > 0 && prev && e.offset === prev.offset + prev.length ? 0 : e.offset + 1)
  })
  return new Uint8Array(out)
}

const HEADER = 127
const ROOT_MAX = 16_384 - HEADER

/** Build a PMTiles v3 archive. Empty tiles (zero bytes) are left out; readers treat a missing tile as empty. */
export const write = async (tiles: Iterable<WriteTile>, options: WriteOptions): Promise<Uint8Array> => {
  const sorted = [...tiles].filter((t) => t.bytes.byteLength > 0).map((t) => ({ ...t, id: zxyToTileId(t.z, t.x, t.y) }))
  sorted.sort((a, b) => a.id - b.id)
  if (sorted.length === 0) throw new Error("PMTiles.write: no tiles")
  const compress = options.gzip ?? true

  const blobs: Array<Uint8Array> = []
  const entries: Array<Entry> = []
  let offset = 0
  for (const t of sorted) {
    const bytes = compress ? await gzip(t.bytes) : t.bytes
    entries.push({ tileId: t.id, offset, length: bytes.byteLength, runLength: 1 })
    blobs.push(bytes)
    offset += bytes.byteLength
  }

  // root directory, or a root of leaf directories when the entries don't fit in the first 16 KB
  let root = directory(entries)
  let leaves: Uint8Array = new Uint8Array(0)
  if (root.byteLength > ROOT_MAX) {
    for (let perLeaf = 4096; ; perLeaf *= 2) {
      const parts: Array<Uint8Array> = []
      const rootEntries: Array<Entry> = []
      let leafOffset = 0
      for (let i = 0; i < entries.length; i += perLeaf) {
        const leaf = directory(entries.slice(i, i + perLeaf))
        rootEntries.push({ tileId: entries[i]!.tileId, offset: leafOffset, length: leaf.byteLength, runLength: 0 })
        parts.push(leaf)
        leafOffset += leaf.byteLength
      }
      root = directory(rootEntries)
      if (root.byteLength <= ROOT_MAX) {
        leaves = concat(parts)
        break
      }
    }
  }

  const metadata = new TextEncoder().encode(JSON.stringify(options.metadata))
  const zooms = sorted.map((t) => t.z)
  const [w, s, e, n] = options.bounds
  const center = options.center ?? [(w + e) / 2, (s + n) / 2, Math.min(...zooms)]
  const metadataOffset = HEADER + root.byteLength
  const leafOffset = metadataOffset + metadata.byteLength
  const dataOffset = leafOffset + leaves.byteLength

  const header = new DataView(new ArrayBuffer(HEADER))
  new Uint8Array(header.buffer).set(new TextEncoder().encode("PMTiles"))
  header.setUint8(7, 3)
  const u64 = (at: number, v: number) => header.setBigUint64(at, BigInt(v), true)
  u64(8, HEADER)
  u64(16, root.byteLength)
  u64(24, metadataOffset)
  u64(32, metadata.byteLength)
  u64(40, leafOffset)
  u64(48, leaves.byteLength)
  u64(56, dataOffset)
  u64(64, offset)
  u64(72, entries.length) // addressed tiles
  u64(80, entries.length) // tile entries
  u64(88, entries.length) // tile contents (no de-duplication)
  header.setUint8(96, 1) // clustered: tile data is in tile id order
  header.setUint8(97, 1) // internal compression: none
  header.setUint8(98, compress ? 2 : 1)
  header.setUint8(99, tileTypeOf[options.encoding ?? "mvt"])
  header.setUint8(100, Math.min(...zooms))
  header.setUint8(101, Math.max(...zooms))
  const e7 = (at: number, v: number) => header.setInt32(at, Math.round(v * 1e7), true)
  e7(102, w), e7(106, s), e7(110, e), e7(114, n)
  header.setUint8(118, center[2])
  e7(119, center[0]), e7(123, center[1])

  return concat([new Uint8Array(header.buffer), root, metadata, leaves, ...blobs])
}

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0))
  let at = 0
  for (const p of parts) out.set(p, at), (at += p.byteLength)
  return out
}
