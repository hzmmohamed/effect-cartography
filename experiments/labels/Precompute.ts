/**
 * Label placement decided once, where the data is, instead of on every
 * client's main thread: each point gets the lowest integer zoom at which its
 * label fits (`lz`), and the layer's filter is `lz <= zoom`.
 *
 * Greedy by priority, zoom by zoom: a label placed at zoom z stays placed at
 * every higher zoom (its box only shrinks on the ground), so `lz` is enough to
 * say what shows everywhere. Boxes are tested at the integer zoom, the low end
 * of the range a tile is shown at, where they are largest on the ground.
 *
 * It reads no camera, no user and no state, so the result can be baked into
 * tiles and cached for everybody. It is only right while the map is north-up
 * and unpitched: a rotated label box is not the box tested here.
 */
export interface Options {
  readonly minZoom: number
  readonly maxZoom: number
  /** Label box in pixels, relative to the point: [left, top, right, bottom]. */
  readonly box: (index: number) => readonly [number, number, number, number]
  /** Higher first. */
  readonly priority: (index: number) => number
}

const TILE = 512

export const labelZooms = (lngLat: ReadonlyArray<readonly [number, number]>, options: Options): Uint8Array => {
  const n = lngLat.length
  const out = new Uint8Array(n).fill(options.maxZoom + 1)
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => options.priority(b) - options.priority(a))
  // mercator in [0, 1]
  const mx = new Float64Array(n)
  const my = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    mx[i] = (lngLat[i]![0] + 180) / 360
    my[i] = (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lngLat[i]![1] * Math.PI) / 360))) / 360
  }
  const boxes = order.map((i) => options.box(i))
  const CELL = 64
  for (let z = options.minZoom; z <= options.maxZoom; z++) {
    const world = TILE * 2 ** z
    const grid = new Map<number, Array<number>>() // cell → [l, t, r, b, …] of placed boxes
    const cells = Math.ceil(world / CELL)
    const hits = (l: number, t: number, r: number, b: number) => {
      for (let cx = Math.floor(l / CELL); cx <= Math.floor(r / CELL); cx++) {
        for (let cy = Math.floor(t / CELL); cy <= Math.floor(b / CELL); cy++) {
          const cell = grid.get(cy * cells + cx)
          if (!cell) continue
          for (let k = 0; k < cell.length; k += 4) if (l < cell[k + 2]! && r > cell[k]! && t < cell[k + 3]! && b > cell[k + 1]!) return true
        }
      }
      return false
    }
    const insert = (l: number, t: number, r: number, b: number) => {
      for (let cx = Math.floor(l / CELL); cx <= Math.floor(r / CELL); cx++) {
        for (let cy = Math.floor(t / CELL); cy <= Math.floor(b / CELL); cy++) {
          const key = cy * cells + cx
          let cell = grid.get(key)
          if (!cell) grid.set(key, cell = [])
          cell.push(l, t, r, b)
        }
      }
    }
    // labels already placed at a lower zoom keep their place; then the rest, by priority
    for (const pass of [0, 1]) {
      for (let k = 0; k < n; k++) {
        const i = order[k]!
        const placed = out[i]! < z
        if ((pass === 0) !== placed) continue
        const [bl, bt, br, bb] = boxes[k]!
        const x = mx[i]! * world
        const y = my[i]! * world
        const l = x + bl, t = y + bt, r = x + br, b = y + bb
        if (pass === 1 && hits(l, t, r, b)) continue
        insert(l, t, r, b)
        if (pass === 1) out[i] = z
      }
    }
  }
  return out
}
