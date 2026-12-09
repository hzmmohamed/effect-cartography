/**
 * The id raster: which features cover each pixel of a tile.
 *
 * **Overlaps.** A pixel holds a short stack of candidates, topmost first, not
 * just the winner. A feature hidden by state at lookup time (say, a stop on a
 * route that is filtered out) is skipped and the next candidate is tried, so
 * hiding a feature reveals the one beneath it without making a new tile.
 *
 * The stack keeps only the topmost feature of each *visibility class*: same
 * layer, same column values (the only things its `visible` expression reads
 * besides state and zoom). Features of one class are shown or hidden
 * together, so the topmost visible feature is always the topmost of its
 * class, and nothing a filter could reveal is dropped. With a route filter the
 * classes are the routes, so 40 overlapping stops on 3 routes need 3 slots,
 * not 40. Only when more than `depth` classes overlap is the bottom one
 * dropped, and the pixel counted in `truncated`.
 *
 * **Palette.** Distinct stacks are far fewer than pixels, so each distinct
 * stack becomes a palette entry and a pixel stores the entry's index. The
 * palette is a trie (top feature, entry of the stack beneath), so overlapping
 * stacks share their tails. Pixels are then run-length encoded, with a run
 * either repeating one entry or copying the row above (the inside of a disc
 * or a line repeats from row to row), and the whole tile is gzipped
 * (`CompressionStream`, in browsers, workers and Node alike).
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
  /** The palette as a trie: entry e is `top[e]` above the stack of entry `parent[e]` (< e). */
  readonly top: ReadonlyArray<number>
  readonly parent: ReadonlyArray<number>
  /** Pixels where more than `depth` features overlapped and the bottom ones were dropped. */
  readonly truncated: number
}

/**
 * Draw features (bottom to top) into stacks. `reach` is each feature's hit
 * distance in raster pixels; `classOf` its visibility class (default: every
 * feature its own class).
 */
export const rasterize = (
  features: ReadonlyArray<PickFeature>,
  reach: ReadonlyArray<number>,
  size: number,
  depth: number,
  classOf?: ReadonlyArray<number>
): Raster => {
  const n = size * size
  const slots = new Int32Array(n * depth) // bottom → top within a pixel
  const count = new Uint8Array(n)
  const overflowed = new Uint8Array(n)

  const cls = classOf ?? features.map((_, i) => i)
  const mark = (p: number, f: number) => {
    let c = count[p]!
    const base = p * depth
    if (c > 0 && slots[base + c - 1] === f) return // a line already covers this pixel
    // the feature now on top makes any feature of its class beneath it redundant
    const k = cls[f]
    for (let i = 0; i < c; i++) {
      if (cls[slots[base + i]!] === k) {
        slots.copyWithin(base + i, base + i + 1, base + c)
        c--
        break // at most one per class is ever kept
      }
    }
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

  // The palette is a trie: an entry is (top feature, entry for the rest of the stack), so a
  // stack shares its tail with every stack that has the same features beneath.
  const pixels = new Uint32Array(n)
  const top = [-1]
  const parent = [0]
  const stacks: Array<Int32Array> = [new Int32Array(0)]
  const index = new Map<number, number>() // (feature, parent) → entry
  const intern = (f: number, rest: number) => {
    const k = f * 67_108_864 + rest // exact in a double while entries < 2^26 and features < 2^27
    let e = index.get(k)
    if (e === undefined) {
      e = top.length
      top.push(f)
      parent.push(rest)
      const tail = stacks[rest]!
      const stack = new Int32Array(tail.length + 1)
      stack[0] = f
      stack.set(tail, 1)
      stacks.push(stack)
      index.set(k, e)
    }
    return e
  }
  let truncated = 0
  for (let p = 0; p < n; p++) {
    const c = count[p]!
    if (c === 0) continue
    truncated += overflowed[p]!
    let e = 0
    for (let i = 0; i < c; i++) e = intern(slots[p * depth + i]!, e) // bottom first, so the top ends up first
    pixels[p] = e
  }
  return { size, pixels, stacks, top, parent, truncated }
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
  readonly v: 2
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
  /** Palette entries, the empty one included. */
  readonly entries: number
}

const zigzag = (n: number) => (n >= 0 ? n * 2 : -n * 2 - 1)
const unzigzag = (n: number) => (n % 2 === 0 ? n / 2 : -(n + 1) / 2)

const writeVarint = (out: Array<number>, v: number) => {
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
}

/**
 * Header JSON; the palette trie as (feature, parent) varint pairs; then pixel
 * runs as varint tokens: `length << 1 | 1` copies the row above, `length << 1`
 * is followed by the palette index it repeats. Uncompressed.
 */
export const pack = (header: Omit<Header, "entries" | "size" | "truncated">, raster: Raster): Uint8Array => {
  const body: Array<number> = []
  // entries are made in scan order, so neighbours are close: store differences, zigzagged
  for (let e = 1; e < raster.top.length; e++) {
    writeVarint(body, zigzag(raster.top[e]! - raster.top[e - 1]!))
    writeVarint(body, e - raster.parent[e]!)
  }
  let last = 0
  const px = raster.pixels
  const w = raster.size
  for (let i = 0; i < px.length;) {
    let j = i
    if (i >= w && px[i] === px[i - w]) {
      while (j < px.length && px[j] === px[j - w]) j++
      writeVarint(body, ((j - i) << 1) | 1)
    } else {
      const v = px[i]!
      while (j < px.length && px[j] === v && !(j >= w && px[j - w] === v && j > i)) j++
      writeVarint(body, (j - i) << 1)
      writeVarint(body, zigzag(v - last))
      last = v
    }
    i = j
  }
  const full: Header = { ...header, size: raster.size, truncated: raster.truncated, entries: raster.top.length }
  const json = new TextEncoder().encode(JSON.stringify(full))
  const out = new Uint8Array(4 + json.length + body.length)
  new DataView(out.buffer).setUint32(0, json.length, true)
  out.set(json, 4)
  out.set(body, 4 + json.length)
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
  if (header.v !== 2) throw new Error(`unknown pick tile version ${String(header.v)}`)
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
  const top = [-1]
  const parent = [0]
  const stacks: Array<Int32Array> = [new Int32Array(0)]
  for (let e = 1; e < header.entries; e++) {
    const f = top[e - 1]! + unzigzag(read())
    const rest = e - read()
    top.push(f)
    parent.push(rest)
    const tail = stacks[rest]!
    const stack = new Int32Array(tail.length + 1)
    stack[0] = f
    stack.set(tail, 1)
    stacks.push(stack)
  }
  const w = header.size
  const pixels = new Uint32Array(w * w)
  let p = 0
  let last = 0
  while (i < bytes.length) {
    const t = read()
    const run = Math.floor(t / 2)
    if (t & 1) {
      // a run longer than a row copies pixels this run wrote: go a row at a time
      for (let done = 0; done < run; done += w) pixels.copyWithin(p + done, p + done - w, p + done - w + Math.min(w, run - done))
    } else {
      const v = (last += unzigzag(read()))
      if (v !== 0) pixels.fill(v, p, p + run)
    }
    p += run
  }
  const features = header.features.map((f) => ({ layer: f[0] as number, id: f[1] as string | number, columns: f.slice(2) }))
  return { header, raster: { size: w, pixels, stacks, top, parent, truncated: header.truncated }, features }
}

const through = async (bytes: Uint8Array, stream: TransformStream<Uint8Array, Uint8Array>): Promise<Uint8Array> =>
  new Uint8Array(await new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream)).arrayBuffer())

export const gzip = (bytes: Uint8Array) => through(bytes, new CompressionStream("gzip") as TransformStream<Uint8Array, Uint8Array>)
export const gunzip = (bytes: Uint8Array) => through(bytes, new DecompressionStream("gzip") as TransformStream<Uint8Array, Uint8Array>)
