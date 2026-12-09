/**
 * The id raster: which features cover each pixel of a tile.
 *
 * **Overlaps.** A pixel holds a short stack of candidates, topmost first (up
 * to `spec.depth`, default 4), not just the winner. A feature hidden by state
 * at lookup time (say, a stop on a route that is filtered out) is skipped and
 * the next candidate is tried, so hiding a feature reveals the one beneath it
 * without making a new tile. When more than `depth` features overlap a pixel,
 * the bottom ones are dropped and counted in `truncated`: if all the kept ones
 * are hidden, the pick misses a feature MapLibre would find.
 *
 * **Palette.** Distinct stacks are few (most pixels are empty or covered by
 * one feature), so each distinct stack becomes a palette entry and a pixel
 * stores the entry's index. Rows of pixels are then run-length encoded, and
 * the whole tile is gzipped (`CompressionStream`, in browsers, workers and
 * Node alike).
 *
 * **Resolution.** One raster pixel per screen pixel at the raster's zoom:
 * 512 × 2^(level − z) pixels across, so 512 at an integer zoom and 861 at
 * z + 0.75. See `PickTile` for the zoom levels and the tolerance.
 */
import { evaluate, type PickFeature, segmentDistance2 } from "./Features.ts"
import type { Spec } from "./Spec.ts"

export interface Raster {
  readonly size: number
  /** Palette index per pixel, row by row; 0 is the empty stack. */
  readonly pixels: Uint32Array
  /** The palette: candidate feature indices, topmost first. Entry 0 is empty. */
  readonly stacks: ReadonlyArray<Int32Array>
  /** Pixels where more than `depth` features overlapped and the bottom ones were dropped. */
  readonly truncated: number
}

/**
 * Draw features (bottom to top) into stacks. `reach` is each feature's hit
 * distance in raster pixels.
 */
export const rasterize = (
  features: ReadonlyArray<PickFeature>,
  reach: ReadonlyArray<number>,
  size: number,
  depth: number
): Raster => {
  const n = size * size
  const slots = new Int32Array(n * depth) // bottom → top within a pixel
  const count = new Uint8Array(n)
  const overflowed = new Uint8Array(n)

  const mark = (p: number, f: number) => {
    const c = count[p]!
    const base = p * depth
    if (c > 0 && slots[base + c - 1] === f) return // a line already covers this pixel
    if (c < depth) {
      slots[base + c] = f
      count[p] = c + 1
    } else {
      slots.copyWithin(base, base + 1, base + depth) // drop the bottom one
      slots[base + depth - 1] = f
      overflowed[p] = 1
    }
  }

  features.forEach((f, fi) => {
    const r = reach[fi]!
    if (!(r > 0)) return
    const r2 = r * r
    for (const part of f.geometry) {
      if (f.kind === "circle") {
        for (const c of part) {
          const y0 = Math.max(0, Math.floor(c.y - r)), y1 = Math.min(size - 1, Math.ceil(c.y + r))
          const x0 = Math.max(0, Math.floor(c.x - r)), x1 = Math.min(size - 1, Math.ceil(c.x + r))
          for (let y = y0; y <= y1; y++) {
            const dy = y + 0.5 - c.y
            for (let x = x0; x <= x1; x++) {
              const dx = x + 0.5 - c.x
              if (dx * dx + dy * dy <= r2) mark(y * size + x, fi)
            }
          }
        }
      } else {
        for (let i = 1; i < part.length; i++) {
          const a = part[i - 1]!, b = part[i]!
          const y0 = Math.max(0, Math.floor(Math.min(a.y, b.y) - r)), y1 = Math.min(size - 1, Math.ceil(Math.max(a.y, b.y) + r))
          const x0 = Math.max(0, Math.floor(Math.min(a.x, b.x) - r)), x1 = Math.min(size - 1, Math.ceil(Math.max(a.x, b.x) + r))
          for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) if (segmentDistance2(x + 0.5, y + 0.5, a, b) <= r2) mark(y * size + x, fi)
          }
        }
      }
    }
  })

  // palette of distinct stacks, topmost first
  const pixels = new Uint32Array(n)
  const stacks: Array<Int32Array> = [new Int32Array(0)]
  const index = new Map<string, number>()
  let truncated = 0
  for (let p = 0; p < n; p++) {
    const c = count[p]!
    if (c === 0) continue
    truncated += overflowed[p]!
    const stack = new Int32Array(c)
    for (let i = 0; i < c; i++) stack[i] = slots[p * depth + c - 1 - i]!
    const k = c === 1 ? String(stack[0]) : stack.join(",")
    let e = index.get(k)
    if (e === undefined) {
      e = stacks.length
      stacks.push(stack)
      index.set(k, e)
    }
    pixels[p] = e
  }
  return { size, pixels, stacks, truncated }
}

/** Each feature's reach at `zoom`, scaled from screen to raster pixels. */
export const reaches = (spec: Spec, features: ReadonlyArray<PickFeature>, zoom: number, rasterPerScreen: number): Array<number> =>
  features.map((f) => Number(evaluate(spec.layers[f.layer]!.reach, zoom, f.properties)) * rasterPerScreen)

// ── wire format ──────────────────────────────────────────────────────────────

/** What a pick tile carries per feature: its layer, id, and the columns its layer's `visible` reads. */
export interface TileFeature {
  readonly layer: number
  readonly id: string | number
  readonly columns: ReadonlyArray<unknown>
}

export interface Header {
  readonly v: 1
  readonly key: string
  readonly z: number
  readonly x: number
  readonly y: number
  readonly level: number
  readonly size: number
  readonly truncated: number
  /** Layer ids, so a tile is readable without the spec (and checked against it). */
  readonly layers: ReadonlyArray<string>
  /** `[layer, id, ...columns]` per feature. */
  readonly features: ReadonlyArray<ReadonlyArray<unknown>>
  /** Palette entries after the empty one. */
  readonly stacks: ReadonlyArray<ReadonlyArray<number>>
}

const writeVarint = (out: Array<number>, v: number) => {
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
}

/** Header JSON, then (run length, palette index) varint pairs over all pixels. Uncompressed. */
export const pack = (header: Omit<Header, "stacks" | "size" | "truncated">, raster: Raster): Uint8Array => {
  const runs: Array<number> = []
  const px = raster.pixels
  for (let i = 0; i < px.length;) {
    const v = px[i]!
    let j = i + 1
    while (j < px.length && px[j] === v) j++
    writeVarint(runs, j - i)
    writeVarint(runs, v)
    i = j
  }
  const full: Header = {
    ...header,
    size: raster.size,
    truncated: raster.truncated,
    stacks: raster.stacks.slice(1).map((s) => Array.from(s))
  }
  const json = new TextEncoder().encode(JSON.stringify(full))
  const out = new Uint8Array(4 + json.length + runs.length)
  new DataView(out.buffer).setUint32(0, json.length, true)
  out.set(json, 4)
  out.set(runs, 4 + json.length)
  return out
}

export interface Unpacked {
  readonly header: Header
  readonly raster: Raster
  readonly features: ReadonlyArray<TileFeature>
}

export const unpack = (bytes: Uint8Array): Unpacked => {
  const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true)
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + len))) as Header
  if (header.v !== 1) throw new Error(`unknown pick tile version ${String(header.v)}`)
  const pixels = new Uint32Array(header.size * header.size)
  let p = 0
  let i = 4 + len
  const read = () => {
    let v = 0
    let shift = 0
    let b: number
    do {
      b = bytes[i++]!
      v += (b & 0x7f) * 2 ** shift
      shift += 7
    } while (b & 0x80)
    return v
  }
  while (i < bytes.length) {
    const run = read()
    const v = read()
    if (v !== 0) pixels.fill(v, p, p + run)
    p += run
  }
  const stacks = [new Int32Array(0), ...header.stacks.map((s) => Int32Array.from(s))]
  const features = header.features.map((f) => ({ layer: f[0] as number, id: f[1] as string | number, columns: f.slice(2) }))
  return { header, raster: { size: header.size, pixels, stacks, truncated: header.truncated }, features }
}

const through = async (bytes: Uint8Array, stream: TransformStream<Uint8Array, Uint8Array>): Promise<Uint8Array> =>
  new Uint8Array(await new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream)).arrayBuffer())

export const gzip = (bytes: Uint8Array) => through(bytes, new CompressionStream("gzip") as TransformStream<Uint8Array, Uint8Array>)
export const gunzip = (bytes: Uint8Array) => through(bytes, new DecompressionStream("gzip") as TransformStream<Uint8Array, Uint8Array>)
