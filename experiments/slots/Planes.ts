/**
 * Cooked index planes over one slot table, and four ways to keep what a
 * hidden feature covers:
 *
 *   A  one plane              a pixel stores the topmost (slot, role) entry. The toy's scheme: holes under a filter.
 *   B  one plane per class    each visibility class paints its own plane, with the draw order per pixel;
 *                             compose = the highest-order entry among visible classes. B0: no order, classes in a fixed order.
 *   C  candidate stack        a pixel stores a short stack, the topmost entry of each visibility class
 *                             (`@stagemap/pick`'s rasterizer, unchanged); lookup walks it to the first visible entry.
 *   D  stack palette          C's stacks *are* the palette: a pixel stores a stack index, a state change resolves
 *                             each distinct stack to one colour. Lookup is one CLUT read, like A.
 *
 * Geometry is in pixels of 512 px tiles at an integer zoom z, as MapLibre and
 * pick tiles use it; sizes are evaluated at z.
 */
import { Evaluate, type Layer as L } from "@stagemap/style"
import { Raster } from "@stagemap/pick"
import type { Features } from "@stagemap/pick"
import { type Role, type Table } from "./Slots.ts"

type Layer = L.Layer
type Point = Features.Point
type Props = Readonly<Record<string, unknown>>

export const SIZE = 512

export interface Feature {
  readonly geometry: { readonly type: string; readonly coordinates: any }
  readonly properties: Props
}

/** One thing a rasterizer draws: a line, a circle's stroke ring, or its body. */
export interface Element {
  readonly layer: number
  /** Index of the feature in its source's array. */
  readonly feature: number
  readonly id: string | number
  readonly kind: "circle" | "line"
  readonly role: Role
  /** World pixels at z. */
  readonly geometry: ReadonlyArray<ReadonlyArray<Point>>
  readonly reach: number
  readonly slot: number
  /** (slot, role) → index in the cooked CLUT; 0 is the paper. */
  readonly entry: number
  readonly cls: number
  readonly bbox: readonly [number, number, number, number]
}

export const worldPixel = (lng: number, lat: number, z: number): Point => {
  const size = SIZE * 2 ** z
  const r = (lat * Math.PI) / 180
  return { x: ((lng + 180) / 360) * size, y: ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * size }
}

/** The cooked CLUT's index: (slot, role) pairs, interned. Entry 0 is the paper. */
export interface Entries {
  readonly list: Array<readonly [number, Role]>
  of(slot: number, role: Role): number
}
export const entries = (): Entries => {
  const list: Array<readonly [number, Role]> = [[-1, "fill"]]
  const index = new Map<string, number>()
  return {
    list,
    of: (slot, role) => {
      const k = `${slot}/${role}`
      let e = index.get(k)
      if (e === undefined) {
        index.set(k, e = list.length)
        list.push([slot, role])
      }
      return e
    }
  }
}

/** Every element of `layers` over `data` at zoom z, bottom to top (style order, then data order, ring under body). */
export const elements = (table: Table, ents: Entries, data: Readonly<Record<string, ReadonlyArray<Feature>>>, z: number): Array<Element> => {
  const out: Array<Element> = []
  table.layers.forEach((layer: Layer, li) => {
    if (layer.type !== "circle" && layer.type !== "line") return
    const num = (p: string, properties: Props, fallback: number) =>
      layer.paint[p] === undefined ? fallback : Number(Evaluate.node(layer.paint[p]!, { zoom: z, properties }))
    const idField = layer.source?.idField
    ;(data[layer.source!.id] ?? []).forEach((f, fi) => {
      const p = f.properties
      const slot = table.slotOf(li, p)
      const cls = table.rows[slot]!.visibilityClass
      const id = (idField ? p[idField] : fi) as string | number
      if (layer.type === "circle" && f.geometry.type === "Point") {
        const c = worldPixel(f.geometry.coordinates[0], f.geometry.coordinates[1], z)
        const r = num("circle-radius", p, 5)
        const sw = num("circle-stroke-width", p, 0)
        const disc = (reach: number, role: Role): Element => ({
          layer: li, feature: fi, id, kind: "circle", role, geometry: [[c]], reach, slot, entry: ents.of(slot, role), cls,
          bbox: [c.x - reach, c.y - reach, c.x + reach, c.y + reach]
        })
        if (sw > 0) out.push(disc(r + sw, "stroke"))
        out.push(disc(r, "fill"))
      } else if (layer.type === "line" && f.geometry.type === "LineString") {
        const pts = (f.geometry.coordinates as ReadonlyArray<readonly [number, number]>).map(([lng, lat]) => worldPixel(lng, lat, z))
        const half = num("line-width", p, 1) / 2
        const xs = pts.map((q) => q.x), ys = pts.map((q) => q.y)
        out.push({
          layer: li, feature: fi, id, kind: "line", role: "fill", geometry: [pts], reach: half, slot, entry: ents.of(slot, "fill"), cls,
          bbox: [Math.min(...xs) - half, Math.min(...ys) - half, Math.max(...xs) + half, Math.max(...ys) + half]
        })
      }
    })
  })
  return out
}

/** Elements touching tile (tx, ty), in tile pixels; `index` is each one's position in the full list (its draw order). */
export const inTile = (all: ReadonlyArray<Element>, tx: number, ty: number) => {
  const ox = tx * SIZE, oy = ty * SIZE
  const els: Array<Element> = []
  const index: Array<number> = []
  all.forEach((e, i) => {
    const [x0, y0, x1, y1] = e.bbox
    if (x1 < ox || y1 < oy || x0 > ox + SIZE || y0 > oy + SIZE) return
    els.push({ ...e, geometry: e.geometry.map((part) => part.map((q) => ({ x: q.x - ox, y: q.y - oy }))), bbox: [x0 - ox, y0 - oy, x1 - ox, y1 - oy] })
    index.push(i)
  })
  return { els, index }
}

const dist2 = (px: number, py: number, a: Point, b: Point) => {
  const dx = b.x - a.x, dy = b.y - a.y
  const l2 = dx * dx + dy * dy
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / l2))
  const ex = a.x + t * dx - px, ey = a.y + t * dy - py
  return ex * ex + ey * ey
}

/** The painter's algorithm: call `put(pixel, i)` for every pixel element i covers, in order. A re-render is this with hidden elements left out. */
export const paint = (els: ReadonlyArray<Element>, put: (p: number, i: number) => void, keep: (e: Element) => boolean = () => true) => {
  els.forEach((e, i) => {
    if (!keep(e)) return
    const r2 = e.reach * e.reach
    const [bx0, by0, bx1, by1] = e.bbox
    const y0 = Math.max(0, Math.floor(by0)), y1 = Math.min(SIZE - 1, Math.ceil(by1))
    const x0 = Math.max(0, Math.floor(bx0)), x1 = Math.min(SIZE - 1, Math.ceil(bx1))
    if (e.kind === "circle") {
      const c = e.geometry[0]![0]!
      for (let y = y0; y <= y1; y++) {
        const dy = y + 0.5 - c.y
        for (let x = x0; x <= x1; x++) {
          const dx = x + 0.5 - c.x
          if (dx * dx + dy * dy <= r2) put(y * SIZE + x, i)
        }
      }
    } else {
      const pts = e.geometry[0]!
      for (let k = 1; k < pts.length; k++) {
        const a = pts[k - 1]!, b = pts[k]!
        const sy0 = Math.max(y0, Math.floor(Math.min(a.y, b.y) - e.reach)), sy1 = Math.min(y1, Math.ceil(Math.max(a.y, b.y) + e.reach))
        const sx0 = Math.max(x0, Math.floor(Math.min(a.x, b.x) - e.reach)), sx1 = Math.min(x1, Math.ceil(Math.max(a.x, b.x) + e.reach))
        for (let y = sy0; y <= sy1; y++) for (let x = sx0; x <= sx1; x++) if (dist2(x + 0.5, y + 0.5, a, b) <= r2) put(y * SIZE + x, i)
      }
    }
  })
}

// ── A: one plane ─────────────────────────────────────────────────────────────

export const planeA = (els: ReadonlyArray<Element>): Uint16Array => {
  const plane = new Uint16Array(SIZE * SIZE)
  paint(els, (p, i) => (plane[p] = els[i]!.entry))
  return plane
}

// ── B: one plane per visibility class ────────────────────────────────────────

export interface ClassPlane {
  readonly cls: number
  readonly entry: Uint16Array
  /** Draw order (index in the tile's element list) + 1; 0 where the class drew nothing. */
  readonly order: Uint32Array
  /** First element of the class in draw order: B0 composes classes in this order. */
  readonly first: number
}

export const planesB = (els: ReadonlyArray<Element>): Array<ClassPlane> => {
  const by = new Map<number, ClassPlane>()
  els.forEach((e, i) => {
    if (!by.has(e.cls)) by.set(e.cls, { cls: e.cls, entry: new Uint16Array(SIZE * SIZE), order: new Uint32Array(SIZE * SIZE), first: i })
  })
  paint(els, (p, i) => {
    const plane = by.get(els[i]!.cls)!
    plane.entry[p] = els[i]!.entry
    plane.order[p] = i + 1
  })
  return [...by.values()].sort((a, b) => a.first - b.first)
}

// ── C and D: candidate stacks ────────────────────────────────────────────────

/** A global dictionary of entry stacks (topmost first), shared by every tile. */
export interface Stacks {
  readonly list: Array<Uint16Array>
  of(stack: ArrayLike<number>): number
}
export const stacks = (): Stacks => {
  const list: Array<Uint16Array> = [new Uint16Array(0)]
  const index = new Map<string, number>([["", 0]])
  return {
    list,
    of: (stack) => {
      const k = Array.prototype.join.call(stack, ",")
      let s = index.get(k)
      if (s === undefined) {
        index.set(k, s = list.length)
        list.push(Uint16Array.from(stack as ArrayLike<number>))
      }
      return s
    }
  }
}

export interface Candidates {
  /** `@stagemap/pick`'s raster over the tile's elements: stacks of element indices. */
  readonly raster: Raster.Raster
  /** Global stack id per pixel (stacks of entries). */
  readonly pixels: Uint32Array
  /** Distinct stacks in this tile. */
  readonly local: number
}

/** Rasterize with `@stagemap/pick`'s own code; classes are the slot table's visibility classes. */
export const candidates = (els: ReadonlyArray<Element>, depth: number, dict: Stacks): Candidates => {
  const raster = Raster.rasterize(
    els.map((e) => ({ layer: e.layer, id: e.id, kind: e.kind, geometry: e.geometry, properties: {} })),
    els.map((e) => e.reach),
    SIZE,
    depth,
    els.map((e) => e.cls)
  )
  // element stack → entry stack, per palette entry of the raster
  const map = raster.stacks.map((s) => dict.of(Array.from(s, (i) => els[i]!.entry)))
  const pixels = new Uint32Array(SIZE * SIZE)
  const seen = new Set<number>()
  for (let p = 0; p < pixels.length; p++) {
    const s = map[raster.pixels[p]!]!
    pixels[p] = s
    seen.add(s)
  }
  return { raster, pixels, local: seen.size }
}

// ── resolving and composing ──────────────────────────────────────────────────

/** Per entry: shown under the state? (from the slot's class) */
export const shownEntries = (table: Table, ents: Entries, classShown: Uint8Array): Uint8Array => {
  const out = new Uint8Array(ents.list.length)
  ents.list.forEach(([slot], e) => (out[e] = e === 0 ? 0 : classShown[table.rows[slot]!.visibilityClass]!))
  return out
}

/** D's palette: each stack's colour under the state, the paper where nothing in it is shown. */
export const resolveStacks = (dict: Stacks, shown: Uint8Array, colour: Uint32Array, paper: number): Uint32Array => {
  const out = new Uint32Array(dict.list.length)
  for (let s = 0; s < dict.list.length; s++) {
    const st = dict.list[s]!
    let c = paper
    for (let k = 0; k < st.length; k++) {
      if (shown[st[k]!]) {
        c = colour[st[k]!]!
        break
      }
    }
    out[s] = c
  }
  return out
}

export const lookup = (plane: ArrayLike<number>, clut: Uint32Array, out: Uint32Array) => {
  for (let p = 0; p < out.length; p++) out[p] = clut[plane[p]!]!
}

/** C: walk each pixel's stack. */
export const composeC = (c: Candidates, dict: Stacks, shown: Uint8Array, colour: Uint32Array, paper: number, out: Uint32Array) => {
  for (let p = 0; p < out.length; p++) {
    const st = dict.list[c.pixels[p]!]!
    let v = paper
    for (let k = 0; k < st.length; k++) {
      if (shown[st[k]!]) {
        v = colour[st[k]!]!
        break
      }
    }
    out[p] = v
  }
}

/** B: the highest draw order among visible classes. B0 (`ordered` false): later classes simply cover earlier ones. */
export const composeB = (planes: ReadonlyArray<ClassPlane>, classShown: Uint8Array, colour: Uint32Array, paper: number, out: Uint32Array, ordered: boolean) => {
  out.fill(paper)
  const best = ordered ? new Uint32Array(out.length) : undefined
  for (const plane of planes) {
    if (!classShown[plane.cls]) continue
    const { entry, order } = plane
    if (best) {
      for (let p = 0; p < out.length; p++) {
        const o = order[p]!
        if (o > best[p]!) {
          best[p] = o
          out[p] = colour[entry[p]!]!
        }
      }
    } else {
      for (let p = 0; p < out.length; p++) if (order[p]) out[p] = colour[entry[p]!]!
    }
  }
}

// ── bytes ────────────────────────────────────────────────────────────────────

/** PackBits, as PocketJS's TILESET uses it (byte-oriented). */
export const packbits = (src: Uint8Array): number => {
  let n = 0
  let i = 0
  while (i < src.length) {
    let run = 1
    while (i + run < src.length && run < 128 && src[i + run] === src[i]) run++
    if (run >= 2) {
      n += 2
      i += run
      continue
    }
    let lit = 1
    while (i + lit < src.length && lit < 128 && !(i + lit + 1 < src.length && src[i + lit] === src[i + lit + 1])) lit++
    n += 1 + lit
    i += lit
  }
  return n
}

export const u8 = (a: ArrayLike<number>) => Uint8Array.from(a as ArrayLike<number>)
export const bytesOf = (a: Uint16Array | Uint32Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength)

/** A tile's stack plane as `@stagemap/pick`'s wire format: a trie of entry stacks plus run-length pixels (before gzip). */
export const packStacks = (c: Candidates, dict: Stacks, key: string): Uint8Array => {
  // a trie over the tile's own stacks, entries in first-seen order
  const top = [-1], parent = [0]
  const index = new Map<string, number>()
  const local = new Map<number, number>([[0, 0]])
  const pixels = new Uint32Array(c.pixels.length)
  for (let p = 0; p < pixels.length; p++) {
    const g = c.pixels[p]!
    let e = local.get(g)
    if (e === undefined) {
      const st = dict.list[g]!
      e = 0
      for (let k = st.length - 1; k >= 0; k--) {
        const tk = `${st[k]}/${e}`
        let next = index.get(tk)
        if (next === undefined) {
          index.set(tk, next = top.length)
          top.push(st[k]!)
          parent.push(e)
        }
        e = next
      }
      local.set(g, e)
    }
    pixels[p] = e
  }
  return Raster.pack(
    { v: 2, key, z: 0, x: 0, y: 0, level: 0, layers: [], features: [] },
    { size: SIZE, pixels, stacks: [], top, parent, truncated: c.raster.truncated }
  )
}

// ── E: A plus a patch ────────────────────────────────────────────────────────

/**
 * A's 8-bit plane for every pixel, and a sparse second plane only where a
 * pixel's stack holds more than one class: the only pixels a state change can
 * reveal something at. A state change rewrites A's CLUT and resolves the
 * patch's stacks; the patch is applied over A's lookup.
 */
export interface Patch {
  /** Pixel indices whose stack has more than one entry. */
  readonly at: Uint32Array
  /** Global stack id per patched pixel. */
  readonly stack: Uint32Array
  /** Distinct stacks in the patch. */
  readonly local: number
  /** The patch as a plane of per-tile stack ids (0 = no patch), for sizing. */
  readonly plane: Uint8Array | Uint16Array
}

export const patch = (c: Candidates, dict: Stacks): Patch => {
  const at: Array<number> = []
  const stack: Array<number> = []
  for (let p = 0; p < c.pixels.length; p++) {
    const g = c.pixels[p]!
    if (dict.list[g]!.length > 1) {
      at.push(p)
      stack.push(g)
    }
  }
  const ids = [...new Set(stack)]
  const local = new Map(ids.map((g, i) => [g, i + 1]))
  const plane = ids.length < 256 ? new Uint8Array(c.pixels.length) : new Uint16Array(c.pixels.length)
  at.forEach((p, i) => (plane[p] = local.get(stack[i]!)!))
  return { at: Uint32Array.from(at), stack: Uint32Array.from(stack), local: ids.length, plane }
}

export const applyPatch = (pt: Patch, resolved: Uint32Array, out: Uint32Array) => {
  for (let i = 0; i < pt.at.length; i++) out[pt.at[i]!] = resolved[pt.stack[i]!]!
}
