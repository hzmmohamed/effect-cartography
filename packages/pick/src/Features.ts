/**
 * The geometry both pick-tile rendering and the server index work from: the
 * features of the vector tiles the map draws, decoded once, in draw order,
 * with the spec's hard filter applied.
 *
 * Coordinates are tile pixels: `size` pixels across the tile (512 at the
 * tile's own zoom, as MapLibre draws a 512 px vector tile). Above the
 * tileset's deepest zoom a child tile is cut from its ancestor the way
 * MapLibre overzooms: same geometry, scaled and offset.
 */
import { VectorTile } from "@mapbox/vector-tile"
import { Evaluate } from "@stagemap/style"
import { PbfReader } from "pbf"
import type { Kind, PickLayer, Spec } from "./Spec.ts"

export interface Point {
  readonly x: number
  readonly y: number
}

export interface PickFeature {
  /** Index into `spec.layers`. */
  readonly layer: number
  readonly id: string | number
  readonly kind: Kind
  /** Points (one ring per point) or line strings, in tile pixels. */
  readonly geometry: ReadonlyArray<ReadonlyArray<Point>>
  readonly properties: Readonly<Record<string, unknown>>
}

/** Where a pick tile sits relative to the vector tile its data comes from. */
export interface Frame {
  readonly z: number
  readonly x: number
  readonly y: number
  /** The tile whose data is used: the same tile, or an ancestor at the tileset's deepest zoom. */
  readonly source: { readonly z: number; readonly x: number; readonly y: number }
}

export const frame = (z: number, x: number, y: number, maxTileZoom: number): Frame => {
  if (z <= maxTileZoom) return { z, x, y, source: { z, x, y } }
  const k = 2 ** (z - maxTileZoom)
  return { z, x, y, source: { z: maxTileZoom, x: Math.floor(x / k), y: Math.floor(y / k) } }
}

/** Web Mercator: a lng/lat as a fractional tile position at zoom z. */
export const tilePosition = (lng: number, lat: number, z: number): Point => {
  const n = 2 ** z
  const r = (Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180
  return { x: ((lng + 180) / 360) * n, y: ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n }
}

/** Evaluate a spec expression; status and state read their initial values unless given. */
export const evaluate = (
  node: PickLayer["reach"],
  zoom: number,
  properties: Readonly<Record<string, unknown>>,
  state?: Readonly<Record<string, unknown>>
): unknown => Evaluate.node(node, { zoom, properties, ...(state ? { state } : {}) })

/**
 * Decode the vector tiles (tileset → bytes) into the spec's features, bottom
 * to top: layers in style order, features in tile order within a layer (the
 * order MapLibre draws them without a sort key). Features failing a layer's
 * `keep` at `zoom` are left out.
 */
export const decode = (
  spec: Spec,
  tiles: ReadonlyArray<Uint8Array>,
  at: Frame,
  size: number,
  zoom: number,
  /** Where this tile sits relative to the one being made, in tiles: a neighbour is (±1, ±1). */
  shift: readonly [number, number] = [0, 0]
): Array<PickFeature> => {
  const decoded = tiles.map((bytes) => new VectorTile(new PbfReader(bytes)))
  const k = 2 ** (at.z - at.source.z)
  const ox = at.x - at.source.x * k - shift[0]
  const oy = at.y - at.source.y * k - shift[1]
  const out: Array<PickFeature> = []
  spec.layers.forEach((layer, li) => {
    if (layer.minzoom !== undefined && zoom < layer.minzoom) return
    if (layer.maxzoom !== undefined && zoom >= layer.maxzoom) return
    for (const tile of decoded) {
      const tl = tile.layers[layer.source]
      if (!tl) continue
      // tile units → pick-tile pixels, cropping an ancestor to this child
      const s = (size * k) / tl.extent
      for (let i = 0; i < tl.length; i++) {
        const f = tl.feature(i)
        const props = f.properties as Record<string, unknown>
        if (layer.keep && !evaluate(layer.keep, zoom, props)) continue
        const want = layer.kind === "circle" ? 1 : 2
        if (f.type !== want) continue
        const geometry = f.loadGeometry().map((ring) => ring.map((p) => ({ x: p.x * s - ox * size, y: p.y * s - oy * size })))
        const id = (layer.idField !== undefined ? props[layer.idField] : undefined) ?? f.id ?? i
        out.push({ layer: li, id: id as string | number, kind: layer.kind, geometry, properties: props })
      }
    }
  })
  return out
}

/** Squared distance from p to the segment a–b. */
export const segmentDistance2 = (px: number, py: number, a: Point, b: Point): number => {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const l2 = dx * dx + dy * dy
  let t = l2 === 0 ? 0 : ((px - a.x) * dx + (py - a.y) * dy) / l2
  t = t < 0 ? 0 : t > 1 ? 1 : t
  const ex = a.x + t * dx - px
  const ey = a.y + t * dy - py
  return ex * ex + ey * ey
}

/** Whether a point (tile pixels) is within `reach` pixels of the feature's geometry. */
export const hits = (f: PickFeature, px: number, py: number, reach: number): boolean => {
  const r2 = reach * reach
  for (const part of f.geometry) {
    if (f.kind === "circle") {
      for (const c of part) if ((c.x - px) ** 2 + (c.y - py) ** 2 <= r2) return true
    } else {
      for (let i = 1; i < part.length; i++) if (segmentDistance2(px, py, part[i - 1]!, part[i]!) <= r2) return true
    }
  }
  return false
}

/** The geometry's bounding box in tile pixels: [minX, minY, maxX, maxY]. */
export const bbox = (f: PickFeature): readonly [number, number, number, number] => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const part of f.geometry) {
    for (const p of part) {
      if (p.x < x0) x0 = p.x
      if (p.y < y0) y0 = p.y
      if (p.x > x1) x1 = p.x
      if (p.y > y1) y1 = p.y
    }
  }
  return [x0, y0, x1, y1]
}
