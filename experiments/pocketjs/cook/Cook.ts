/**
 * "Cooking": the staged style and its data baked into PocketJS TILESET
 * pyramids (`contracts/spec/spec.ts`: CLUT8 tiles, one palette per level,
 * PackBits, solid tiles stored as a palette index), the format PocketJS's
 * DeepZoom viewer streams on a 32 MB PSP.
 *
 * The twist is what a palette index means. A pixel does not store a colour: it
 * stores a *slot*, and a slot is everything about the pixel's style that is
 * not known until the device runs:
 *
 *   slot = (the colour under every theme, the visibility class of its feature)
 *
 * so the tiers land like this:
 *
 *   static, feature, zoom   → pixels (which slot, where), baked per level
 *   theme                   → the 1 KB palette: slot → colour
 *   state (`visibleWhen`)   → the same palette: a hidden class maps to the paper colour
 *   status                  → not in the tile; the few hovered/selected features are live nodes on top
 *
 * A theme switch or a route filter rewrites 256 palette entries and re-uploads
 * the tiles on screen. Nothing is re-cooked and nothing is fetched.
 */
import { Evaluate, type Layer as L, type Theme } from "@stagemap/style"
import * as Color from "../../../packages/style/src/internal/color.ts"
import { type Node, walk } from "../../../packages/style/src/internal/node.ts"
import type { Spec } from "../lib/core.ts"
import { type Feature, levelPixels } from "../target/Lower.ts"

type Layer = L.Layer
type Palette = Theme.Palette

export const TILE = 256

export interface Slot {
  /** One colour per theme, in the order the themes were given. */
  readonly colours: ReadonlyArray<string>
  readonly visibleWhen: Node | undefined
  /** A feature of the slot's visibility class, to evaluate `visibleWhen` against. */
  readonly properties: Readonly<Record<string, unknown>>
}

export interface Level {
  readonly level: number
  /** Tile column and row of the grid's top-left tile. */
  readonly x0: number
  readonly y0: number
  readonly cols: number
  readonly rows: number
  /** Row-major; `undefined` where nothing was drawn (the paper shows). */
  readonly tiles: ReadonlyArray<Uint8Array | undefined>
}

export interface Cooked {
  readonly themes: ReadonlyArray<string>
  /** Slot 0 is the paper. */
  readonly slots: ReadonlyArray<Slot>
  readonly levels: ReadonlyArray<Level>
}

export interface Options {
  readonly levels: ReadonlyArray<number>
  /** West, south, east, north. */
  readonly bounds: readonly [number, number, number, number]
  readonly themes: Readonly<Record<string, Palette>>
  /** Bake one state in (features it hides are not drawn). Omit to keep state in the palette. */
  readonly state?: Readonly<Record<string, unknown>>
}

const fieldsOf = (n: Node | undefined): ReadonlyArray<string> => {
  const out = new Set<string>()
  if (n) walk(n, (m) => (m._tag === "Get" || m._tag === "Derived") && out.add(m.field))
  return [...out].sort()
}

export const cook = (layers: ReadonlyArray<Layer>, data: Readonly<Record<string, ReadonlyArray<Feature>>>, options: Options): Cooked => {
  const themes = Object.keys(options.themes)
  const palettes = Object.values(options.themes)
  const paper = layers.find((l) => l.type === "background")
  const slots: Array<Slot> = [{
    colours: palettes.map((palette) => paper ? String(Evaluate.node(paper.paint["background-color"]!, { palette })) : "#ffffff"),
    visibleWhen: undefined,
    properties: {}
  }]
  const slotIds = new Map<string, number>()
  const slotFor = (layer: Layer, property: string, properties: Feature["properties"], level: number, classKey: string): number => {
    const colours = palettes.map((palette) => String(Evaluate.node(layer.paint[property]!, { zoom: level, properties, palette })))
    const key = `${layer.visibleWhen ? classKey : ""}|${colours.join("|")}`
    let id = slotIds.get(key)
    if (id === undefined) {
      id = slots.length
      if (id > 255) throw new Error("more than 256 slots: a CLUT8 tile cannot hold this style (fewer themes, coarser visibility classes, or 16-bit tiles)")
      slots.push({ colours, visibleWhen: layer.visibleWhen, properties })
      slotIds.set(key, id)
    }
    return id
  }

  const levels = options.levels.map((level): Level => {
    const [west, south, east, north] = options.bounds
    const [left, top] = levelPixels(west, north, level)
    const [right, bottom] = levelPixels(east, south, level)
    const x0 = Math.floor(left / TILE)
    const y0 = Math.floor(top / TILE)
    const cols = Math.floor(right / TILE) - x0 + 1
    const rows = Math.floor(bottom / TILE) - y0 + 1
    const tiles: Array<Uint8Array | undefined> = new Array(cols * rows).fill(undefined)
    /** Paint every pixel of the grid inside the box for which `inside` holds. */
    const paint = (minX: number, minY: number, maxX: number, maxY: number, slot: number, inside: (x: number, y: number) => boolean) => {
      const ox = x0 * TILE
      const oy = y0 * TILE
      const ax = Math.max(0, Math.floor(minX - ox))
      const ay = Math.max(0, Math.floor(minY - oy))
      const bx = Math.min(cols * TILE - 1, Math.ceil(maxX - ox))
      const by = Math.min(rows * TILE - 1, Math.ceil(maxY - oy))
      for (let y = ay; y <= by; y++) {
        const row = Math.floor(y / TILE)
        for (let x = ax; x <= bx; x++) {
          // Pixel centres, like a rasteriser.
          if (!inside(x + ox + 0.5, y + oy + 0.5)) continue
          const index = row * cols + Math.floor(x / TILE)
          const tile = tiles[index] ??= new Uint8Array(TILE * TILE)
          tile[(y % TILE) * TILE + (x % TILE)] = slot
        }
      }
    }

    for (const layer of layers) {
      if (layer.type !== "circle" && layer.type !== "line") continue
      const classFields = fieldsOf(layer.visibleWhen)
      const num = (property: string, properties: Feature["properties"]) => Evaluate.node(layer.paint[property]!, { zoom: level, properties, palette: palettes[0]! }) as number
      for (const ft of data[layer.source!.id] ?? []) {
        const p = ft.properties
        if (options.state && layer.visibleWhen && !Evaluate.node(layer.visibleWhen, { properties: p, state: options.state, zoom: level })) continue
        const classKey = classFields.map((f) => String(p[f])).join("|")
        if (layer.type === "circle" && ft.geometry.type === "Point") {
          const [cx, cy] = levelPixels(ft.geometry.coordinates[0], ft.geometry.coordinates[1], level)
          const r = num("circle-radius", p)
          const sw = "circle-stroke-width" in layer.paint ? num("circle-stroke-width", p) : 0
          const disc = (radius: number, slot: number) =>
            paint(cx - radius, cy - radius, cx + radius, cy + radius, slot, (x, y) => (x - cx) ** 2 + (y - cy) ** 2 <= radius * radius)
          if (sw > 0) disc(r + sw, slotFor(layer, "circle-stroke-color", p, level, classKey))
          disc(r, slotFor(layer, "circle-color", p, level, classKey))
        } else if (layer.type === "line" && ft.geometry.type === "LineString") {
          const half = num("line-width", p) / 2
          const slot = slotFor(layer, "line-color", p, level, classKey)
          const points = ft.geometry.coordinates.map(([lng, lat]) => levelPixels(lng, lat, level))
          for (let i = 1; i < points.length; i++) {
            const [ax, ay] = points[i - 1]!
            const [bx, by] = points[i]!
            const [dx, dy] = [bx - ax, by - ay]
            const len2 = dx * dx + dy * dy || 1
            // Round caps and joins: every pixel within half a width of the segment.
            paint(Math.min(ax, bx) - half, Math.min(ay, by) - half, Math.max(ax, bx) + half, Math.max(ay, by) + half, slot, (x, y) => {
              const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2))
              return (x - ax - t * dx) ** 2 + (y - ay - t * dy) ** 2 <= half * half
            })
          }
        }
      }
    }
    return { level, x0, y0, cols, rows, tiles }
  })
  return { themes, slots, levels }
}

/** The 1 KB palette (256 × ABGR) for one theme and one app state: the only thing that changes at run time. */
export const palette = (spec: Spec, cooked: Cooked, theme: string, state: Readonly<Record<string, unknown>> = {}): Uint8Array => {
  const t = cooked.themes.indexOf(theme)
  if (t < 0) throw new Error(`theme ${theme} was not cooked`)
  const out = new Uint8Array(1024)
  const dv = new DataView(out.buffer)
  cooked.slots.forEach((slot, i) => {
    const visible = slot.visibleWhen === undefined || Boolean(Evaluate.node(slot.visibleWhen, { properties: slot.properties, state }))
    const [r, g, b] = Color.parse((visible ? slot : cooked.slots[0]!).colours[t]!)
    dv.setUint32(i * 4, spec.abgr(Math.round(r), Math.round(g), Math.round(b), 255), true)
  })
  return out
}

export interface TilesetStats {
  readonly level: number
  readonly tiles: number
  readonly textured: number
  readonly solid: number
  readonly absent: number
  readonly bytes: number
  /** The same textured tiles as raw RGBA8888, for scale. */
  readonly rgbaBytes: number
}

/** One TILESET entry (spec.ts "TILESET pak entry"), palette baked for the given theme. */
export const encodeTileset = (spec: Spec, level: Level, clut: Uint8Array): { bytes: Uint8Array; stats: TilesetStats } => {
  const count = level.cols * level.rows
  const streams: Array<Uint8Array | number | undefined> = level.tiles.map((tile) => {
    if (!tile) return undefined
    const first = tile[0]!
    if (tile.every((v) => v === first)) return first
    return spec.packbitsEncode(tile)
  })
  const dataBytes = streams.reduce<number>((n, s) => n + (s instanceof Uint8Array ? s.length : 0), 0)
  const paletteOff = spec.TILESET_HEADER_SIZE
  const dirOff = paletteOff + 1024
  const dataOff = dirOff + count * spec.TILESET_DIR_ENTRY_SIZE
  const bytes = new Uint8Array(dataOff + dataBytes)
  const dv = new DataView(bytes.buffer)
  dv.setUint32(0, spec.TILESET_MAGIC, true)
  dv.setUint16(4, spec.TILESET_VERSION, true)
  dv.setUint16(6, spec.TILESET_FLAG_RLE, true)
  dv.setUint16(8, TILE, true)
  dv.setUint16(10, TILE, true)
  dv.setUint16(12, level.cols, true)
  dv.setUint16(14, level.rows, true)
  dv.setUint32(16, paletteOff, true)
  dv.setUint32(20, dirOff, true)
  dv.setUint32(24, dataOff, true)
  bytes.set(clut, paletteOff)
  let at = 0
  let textured = 0
  let solid = 0
  streams.forEach((s, i) => {
    const e = dirOff + i * spec.TILESET_DIR_ENTRY_SIZE
    if (s === undefined) dv.setUint32(e, spec.TILESET_ABSENT, true)
    else if (typeof s === "number") {
      dv.setUint32(e, s, true)
      solid++
    } else {
      dv.setUint32(e, at, true)
      dv.setUint32(e + 4, s.length, true)
      bytes.set(s, dataOff + at)
      at += s.length
      textured++
    }
  })
  return {
    bytes,
    stats: { level: level.level, tiles: count, textured, solid, absent: count - textured - solid, bytes: bytes.length, rgbaBytes: textured * TILE * TILE * 4 }
  }
}

/**
 * Read one tile back, following the steps of PocketJS's own fallback reader
 * (`framework/src/tiles.ts`, `loadTileTexture`): the result is the buffer it
 * hands to `uploadTexture(…, PSM_T8)`: 1024 palette bytes, then the indices.
 * `undefined` for an absent or solid tile, which that reader also refuses.
 */
export const readTile = (spec: Spec, bytes: Uint8Array, index: number): Uint8Array | undefined => {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length < spec.TILESET_HEADER_SIZE || dv.getUint32(0, true) !== spec.TILESET_MAGIC || dv.getUint16(4, true) !== spec.TILESET_VERSION) return undefined
  const [flags, tileW, tileH, cols, rows] = [6, 8, 10, 12, 14].map((o) => dv.getUint16(o, true)) as [number, number, number, number, number]
  const [paletteOff, dirOff, dataOff] = [16, 20, 24].map((o) => dv.getUint32(o, true)) as [number, number, number]
  if (index < 0 || index >= cols * rows) return undefined
  const e = dirOff + index * spec.TILESET_DIR_ENTRY_SIZE
  const off = dv.getUint32(e, true)
  const len = dv.getUint32(e + 4, true)
  if (off === spec.TILESET_ABSENT || len === 0) return undefined
  const stream = bytes.subarray(dataOff + off, dataOff + off + len)
  const indices = flags & spec.TILESET_FLAG_RLE ? spec.packbitsDecode(stream, tileW * tileH) : stream
  if (!indices) return undefined
  const out = new Uint8Array(1024 + tileW * tileH)
  out.set(bytes.subarray(paletteOff, paletteOff + 1024), 0)
  out.set(indices, 1024)
  return out
}
