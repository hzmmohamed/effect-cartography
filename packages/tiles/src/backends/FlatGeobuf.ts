/**
 * FlatGeobuf, tiled on the fly. The file stays on static hosting; for each tile
 * the backend reads the spatial index for the tile's bbox with range requests,
 * fetches only the features it names, and cuts the tile with the same `Tiler`
 * the live server uses. So every tier works, including `prestyled`, from a
 * plain file of raw features.
 *
 * Costs, honestly: at low zoom a tile's bbox covers most of the data, so the
 * read approaches the whole file, and each tile builds its own small index.
 * Clusters are made from the features in the (buffered) bbox, so a cluster on
 * a tile edge can differ from the one a global index makes. Interrupting a tile
 * stops its work, but a range request already sent completes (the reader shares
 * one HTTP client per file and has no per-request signal).
 *
 * `write` produces an indexed file (Hilbert-sorted packed R-tree): the
 * `flatgeobuf` package's own `serialize` writes no index, which a bbox read needs.
 */
import * as Effect from "effect/Effect"
import { Builder } from "flatbuffers"
import Config from "flatgeobuf/lib/mjs/config.js"
import { magicbytes, SIZE_PREFIX_LEN } from "flatgeobuf/lib/mjs/constants.js"
import { Column } from "flatgeobuf/lib/mjs/flat-geobuf/column.js"
import { Header } from "flatgeobuf/lib/mjs/flat-geobuf/header.js"
import { serialize } from "flatgeobuf/lib/mjs/geojson.js"
import { fromFeature } from "flatgeobuf/lib/mjs/geojson/feature.js"
import { type HeaderMeta, fromByteBuffer } from "flatgeobuf/lib/mjs/header-meta.js"
import { HttpReader, type RangeClient } from "flatgeobuf/lib/mjs/http-reader.js"
import { generateLevelBounds, NODE_ITEM_BYTE_LEN } from "flatgeobuf/lib/mjs/packedrtree.js"
import { ByteBuffer } from "flatbuffers"
import type * as Cluster from "../Cluster.ts"
import * as Tiler from "../Tiler.ts"
import { tiers as allTiers, type Tier, type Tile, type TileRequest } from "../TileService.ts"
import { BackendError, fetchFailure, HttpStatus, make as makeBackend, type TileBackend } from "./Backend.ts"

export interface Options {
  readonly name?: string
  /** The file holding a tileset's features for a dataset. */
  readonly url: (r: { readonly dataset: string; readonly source: string }) => string
  /** What the tiler bakes per tier, as for `Tiler.make`. */
  readonly plans: Tiler.Config["plans"]
  readonly clusters?: ReadonlyArray<Cluster.Spec>
  readonly maxZoom?: number
  /** Content version for cache keys: the data file's version and the plans' (`Backend.planVersion`). */
  readonly version: string
  /**
   * Extra margin read around the tile, as a fraction of its width. Default:
   * 0.25 where the tile is clustered (a cluster gathers points from up to its
   * radius away), else 1/32, which covers geojson-vt's own 64/4096 tile buffer.
   */
  readonly buffer?: number
  readonly fetch?: typeof fetch
  /**
   * Merge feature reads separated by less than this many bytes into one request.
   * The library's default is 256 KB (few requests, many bytes read through); a
   * small gap reads only what the index names. Process-wide: the reader keeps it
   * in a global, so the last backend made sets it.
   */
  readonly mergeGap?: number
}

/** Byte ranges over `fetch`. */
const rangeClient = (url: string, fetchImpl: typeof fetch): RangeClient => ({
  getRange: async (begin, length) => {
    const res = await fetchImpl(url, { headers: { range: `bytes=${begin}-${begin + length - 1}` } })
    if (!res.ok) throw new HttpStatus(res.status, "")
    const data = await res.arrayBuffer()
    return res.status === 200 ? data.slice(begin, begin + length) : data
  }
})

/** Web Mercator tile → lng/lat bbox, grown by `buffer` × tile width on each side. */
export const tileBounds = (z: number, x: number, y: number, buffer = 0) => {
  const n = 2 ** z
  const lng = (x: number) => (x / n) * 360 - 180
  const lat = (y: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI
  return { minX: lng(x - buffer), maxX: lng(x + 1 + buffer), minY: lat(y + 1 + buffer), maxY: lat(y - buffer) }
}

export const make = (options: Options): TileBackend<Tier> => {
  const name = options.name ?? "flatgeobuf"
  const fetchImpl = options.fetch ?? ((...a) => fetch(...a))
  if (options.mergeGap !== undefined) Config.global.setExtraRequestThreshold(options.mergeGap)
  const readers = new Map<string, Promise<HttpReader>>()
  const open = (url: string) => {
    let r = readers.get(url)
    if (!r) {
      readers.set(url, r = HttpReader.openSource(rangeClient(url, fetchImpl)))
      r.catch(() => readers.delete(url))
    }
    return r
  }

  return makeBackend({
    name,
    storage: "flatgeobuf",
    encoding: "mvt",
    tiers: allTiers,
    version: `fgb:${options.version}`,
    make: (request: TileRequest) =>
      Effect.gen(function*() {
        const t0 = performance.now()
        const features = yield* Effect.tryPromise({
          try: async () => {
            const reader = await open(options.url(request))
            const out: Array<Tiler.Feature> = []
            const clustered = request.tier !== "raw" && (options.clusters ?? []).some((c) => c.of === request.source && request.z <= c.maxZoom)
            const buffer = options.buffer ?? (clustered ? 0.25 : 1 / 32)
            for await (const f of reader.selectBbox(tileBounds(request.z, request.x, request.y, buffer))) {
              const g = fromFeature(f.id, f.feature, reader.header)
              out.push({ geometry: g.geometry as Tiler.Feature["geometry"], properties: g.properties ?? {} })
            }
            return out
          },
          catch: (e) => fetchFailure(name, request, e)
        })
        // a small index over just these features; geojson-vt cuts from z0 down, so ask it for this tile only
        const tile = yield* Effect.try({
          try: () =>
            Tiler.make({
              data: { [request.source]: features },
              plans: options.plans,
              clusters: options.clusters ?? [],
              maxZoom: options.maxZoom ?? 14
            }).getTile(request),
          catch: (e) => new BackendError({ backend: name, request, reason: e instanceof Error ? e.message : String(e), retryable: false })
        })
        return { ...tile, ms: performance.now() - t0 } satisfies Tile
      })
  })
}

// ── writing an indexed file ──────────────────────────────────────────────────

export interface WriteFeature {
  readonly geometry: GeoJSON.Geometry
  readonly properties: object
}

type Box = readonly [number, number, number, number]

const bboxOf = (g: GeoJSON.Geometry): Box => {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  const walk = (c: unknown): void => {
    if (typeof (c as Array<unknown>)[0] === "number") {
      const [x, y] = c as [number, number]
      minX = Math.min(minX, x), minY = Math.min(minY, y), maxX = Math.max(maxX, x), maxY = Math.max(maxY, y)
    } else for (const d of c as Array<unknown>) walk(d)
  }
  const coordinates = (g: GeoJSON.Geometry): unknown => (g.type === "GeometryCollection" ? g.geometries.map(coordinates) : g.coordinates)
  walk(coordinates(g))
  return [minX, minY, maxX, maxY]
}

/** Position on a 2^16 × 2^16 Hilbert curve (the ordering flatbush and the FlatGeobuf writers use). */
const hilbert = (x: number, y: number): number => {
  let a = x ^ y, b = 0xffff ^ a, c = 0xffff ^ (x | y), d = x & (y ^ 0xffff)
  let A = a | (b >> 1), B = (a >> 1) ^ a, C = ((c >> 1) ^ (b & (d >> 1))) ^ c, D = ((a & (c >> 1)) ^ (d >> 1)) ^ d
  a = A, b = B, c = C, d = D
  A = (a & (a >> 2)) ^ (b & (b >> 2)), B = (a & (b >> 2)) ^ (b & ((a ^ b) >> 2))
  C ^= (a & (c >> 2)) ^ (b & (d >> 2)), D ^= (b & (c >> 2)) ^ ((a ^ b) & (d >> 2))
  a = A, b = B, c = C, d = D
  A = (a & (a >> 4)) ^ (b & (b >> 4)), B = (a & (b >> 4)) ^ (b & ((a ^ b) >> 4))
  C ^= (a & (c >> 4)) ^ (b & (d >> 4)), D ^= (b & (c >> 4)) ^ ((a ^ b) & (d >> 4))
  a = A, b = B, c = C, d = D
  C ^= (a & (c >> 8)) ^ (b & (d >> 8)), D ^= (b & (c >> 8)) ^ ((a ^ b) & (d >> 8))
  a = C ^ (C >> 1), b = D ^ (D >> 1)
  let i0 = x ^ y, i1 = b | (0xffff ^ (i0 | a))
  i0 = (i0 | (i0 << 8)) & 0x00ff00ff, i0 = (i0 | (i0 << 4)) & 0x0f0f0f0f, i0 = (i0 | (i0 << 2)) & 0x33333333, i0 = (i0 | (i0 << 1)) & 0x55555555
  i1 = (i1 | (i1 << 8)) & 0x00ff00ff, i1 = (i1 | (i1 << 4)) & 0x0f0f0f0f, i1 = (i1 | (i1 << 2)) & 0x33333333, i1 = (i1 | (i1 << 1)) & 0x55555555
  return ((i1 << 1) | i0) >>> 0
}

/** The header `serialize` wrote, rebuilt with an index node size and the envelope. */
const indexedHeader = (meta: HeaderMeta, nodeSize: number, envelope: Box): Uint8Array => {
  const b = new Builder()
  const columns = meta.columns
    ? Header.createColumnsVector(b, meta.columns.map((c) => {
      const n = b.createString(c.name)
      Column.startColumn(b)
      Column.addName(b, n)
      Column.addType(b, c.type)
      return Column.endColumn(b)
    }))
    : 0
  const name = b.createString("L1")
  const env = Header.createEnvelopeVector(b, [...envelope])
  Header.startHeader(b)
  Header.addFeaturesCount(b, BigInt(meta.featuresCount))
  Header.addGeometryType(b, meta.geometryType)
  Header.addIndexNodeSize(b, nodeSize)
  Header.addEnvelope(b, env)
  if (columns) Header.addColumns(b, columns)
  Header.addName(b, name)
  b.finishSizePrefixed(Header.endHeader(b))
  return b.asUint8Array()
}

/**
 * An indexed FlatGeobuf file: features sorted along a Hilbert curve, then a
 * packed R-tree (node size 16) over their bboxes. Property columns come from the
 * first feature, as in `flatgeobuf`'s `serialize`.
 */
export const write = (features: ReadonlyArray<WriteFeature>, nodeSize = 16): Uint8Array => {
  if (features.length === 0) throw new Error("FlatGeobuf.write: no features")
  const boxes = features.map((f) => bboxOf(f.geometry))
  const ext: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity]
  for (const [a, b, c, d] of boxes) ext[0] = Math.min(ext[0], a), ext[1] = Math.min(ext[1], b), ext[2] = Math.max(ext[2], c), ext[3] = Math.max(ext[3], d)
  const w = ext[2] - ext[0] || 1, h = ext[3] - ext[1] || 1
  const order = features.map((_, i) => i)
  const hv = boxes.map(([a, b, c, d]) => hilbert(Math.floor((0xffff * ((a + c) / 2 - ext[0])) / w), Math.floor((0xffff * ((b + d) / 2 - ext[1])) / h)))
  order.sort((i, j) => hv[i]! - hv[j]!)

  const plain = serialize({
    type: "FeatureCollection",
    features: order.map((i) => ({ type: "Feature", geometry: features[i]!.geometry, properties: features[i]!.properties as GeoJSON.GeoJsonProperties }))
  })
  const view = new DataView(plain.buffer, plain.byteOffset, plain.byteLength)
  const headerLength = view.getUint32(magicbytes.length, true)
  const featuresStart = magicbytes.length + SIZE_PREFIX_LEN + headerLength
  const bb = new ByteBuffer(plain)
  bb.setPosition(magicbytes.length)
  const meta = fromByteBuffer(bb)

  // feature offsets, relative to the start of the feature section
  const offsets: Array<number> = []
  for (let at = featuresStart; at < plain.byteLength; at += SIZE_PREFIX_LEN + view.getUint32(at, true)) offsets.push(at - featuresStart)

  const levels = generateLevelBounds(features.length, nodeSize)
  const nodes = levels[0]![1] // leaves are last; the root is node 0
  const tree = new DataView(new ArrayBuffer(nodes * NODE_ITEM_BYTE_LEN))
  const box = new Float64Array(nodes * 4)
  const put = (i: number, b: ArrayLike<number>, offset: number) => {
    for (let k = 0; k < 4; k++) box[i * 4 + k] = b[k]!, tree.setFloat64(i * NODE_ITEM_BYTE_LEN + k * 8, b[k]!, true)
    tree.setBigUint64(i * NODE_ITEM_BYTE_LEN + 32, BigInt(offset), true)
  }
  const [leafStart] = levels[0]!
  order.forEach((f, k) => put(leafStart + k, boxes[f]!, offsets[k]!))
  // each parent covers up to `nodeSize` consecutive nodes of the level below; its offset is the first child's index
  for (let l = 0; l < levels.length - 1; l++) {
    const [start, end] = levels[l]!
    let parent = levels[l + 1]![0]
    for (let first = start; first < end; first += nodeSize, parent++) {
      const b = [Infinity, Infinity, -Infinity, -Infinity]
      for (let c = first; c < Math.min(first + nodeSize, end); c++) {
        b[0] = Math.min(b[0]!, box[c * 4]!), b[1] = Math.min(b[1]!, box[c * 4 + 1]!)
        b[2] = Math.max(b[2]!, box[c * 4 + 2]!), b[3] = Math.max(b[3]!, box[c * 4 + 3]!)
      }
      put(parent, b, first)
    }
  }

  const header = indexedHeader(meta, nodeSize, ext)
  const out = new Uint8Array(magicbytes.length + header.byteLength + tree.byteLength + (plain.byteLength - featuresStart))
  out.set(magicbytes)
  out.set(header, magicbytes.length)
  out.set(new Uint8Array(tree.buffer), magicbytes.length + header.byteLength)
  out.set(plain.subarray(featuresStart), magicbytes.length + header.byteLength + tree.byteLength)
  return out
}
