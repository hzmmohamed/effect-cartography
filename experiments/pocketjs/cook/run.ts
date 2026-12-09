/**
 * Toy 3: cook the demo map into PocketJS TILESET pyramids, check the bytes,
 * draw them in PocketJS's core, and size them against a small device.
 *
 *   node pocketjs/cook/run.ts [--n 600,10000,50000] [--levels 10,11,12,13,14,15]
 *
 * Writes cook/results.json and cook/shot-*.png.
 */
import { writeFileSync } from "node:fs"
import * as Color from "../../../packages/style/src/internal/color.ts"
import * as Core from "../lib/core.ts"
import { load, log, writePng } from "../lib/node.ts"
import { center, data, layers, palettes, routeIds } from "../target/demo.ts"
import { levelPixels } from "../target/Lower.ts"
import { cook, encodeTileset, palette, readTile, TILE, type Cooked, type Level } from "./Cook.ts"

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? fallback : process.argv[i + 1]!
}
const counts = arg("n", "600,10000,50000").split(",").map(Number)
const levels = arg("levels", "10,11,12,13,14,15").split(",").map(Number)
const here = new URL("./", import.meta.url).pathname
const W = 480
const H = 272
const bounds = [center[0] - 0.16, center[1] - 0.12, center[0] + 0.16, center[1] + 0.12] as const
const modules = await load()
const { spec } = modules
const timed = <A>(f: () => A): [A, number] => {
  const t = performance.now()
  const a = f()
  return [a, +(performance.now() - t).toFixed(1)]
}

/** A DeepZoom-shaped viewer in PocketJS's core: one image node per tile on screen, one transform for the camera. */
const viewer = (core: Core.Core, cooked: Cooked, level: Level, clut: Uint8Array) => {
  const { ops } = core
  const { PROP, ENUMS, NODE_TYPE, PSM } = spec
  const px = spec.f32Bits
  const absolute = { prop: PROP.posType!, value: ENUMS.PosType!.Absolute! }
  const paperOf = (c: Uint8Array) => new DataView(c.buffer, c.byteOffset).getUint32(0, true)
  const table = (c: Uint8Array) =>
    spec.encodeStyleTable([
      { base: [{ prop: PROP.width!, value: px(W) }, { prop: PROP.height!, value: px(H) }, { prop: PROP.overflow!, value: ENUMS.Overflow!.Hidden! }, { prop: PROP.bgColor!, value: paperOf(c) }] },
      { base: [absolute, { prop: PROP.width!, value: px(1) }, { prop: PROP.height!, value: px(1) }, { prop: PROP.originX!, value: px(-0.5) }, { prop: PROP.originY!, value: px(-0.5) }] },
      { base: [absolute, { prop: PROP.width!, value: px(TILE) }, { prop: PROP.height!, value: px(TILE) }] }
    ])
  ops.loadStyles(table(clut))
  const background = ops.createNode(NODE_TYPE.view)
  ops.setStyle(background, 0)
  const world = ops.createNode(NODE_TYPE.view)
  ops.setStyle(world, 1)
  ops.insertBefore(background, world, 0)
  ops.insertBefore(Core.ROOT, background, 0)
  const mounted = new Map<number, { node: number; texture: number }>()
  let uploaded = 0
  const upload = (index: number, c: Uint8Array) => {
    const buffer = new Uint8Array(1024 + TILE * TILE)
    buffer.set(c, 0)
    buffer.set(level.tiles[index]!, 1024)
    uploaded += buffer.length
    return ops.uploadTexture(buffer, TILE, TILE, PSM.PSM_T8!)
  }
  let current = clut
  return {
    get uploaded() {
      return uploaded
    },
    get resident() {
      return mounted.size
    },
    /** Mount the tiles the view touches, drop the rest, move the world. `zoom` may sit between levels. */
    setCamera: (lng: number, lat: number, zoom: number) => {
      const scale = 2 ** (zoom - level.level)
      const [cx, cy] = levelPixels(lng, lat, level.level)
      const ox = level.x0 * TILE
      const oy = level.y0 * TILE
      const want = new Set<number>()
      for (let row = Math.floor((cy - H / 2 / scale - oy) / TILE); row <= Math.floor((cy + H / 2 / scale - oy) / TILE); row++) {
        for (let col = Math.floor((cx - W / 2 / scale - ox) / TILE); col <= Math.floor((cx + W / 2 / scale - ox) / TILE); col++) {
          if (row < 0 || col < 0 || row >= level.rows || col >= level.cols) continue
          if (level.tiles[row * level.cols + col]) want.add(row * level.cols + col)
        }
      }
      for (const [index, m] of mounted) {
        if (want.has(index)) continue
        ops.removeChild(world, m.node)
        ops.destroyNode(m.node)
        ops.freeTexture(m.texture)
        mounted.delete(index)
      }
      for (const index of want) {
        if (mounted.has(index)) continue
        const node = ops.createNode(NODE_TYPE.image)
        ops.setStyle(node, 2)
        ops.setProp(node, PROP.insetL!, (index % level.cols) * TILE)
        ops.setProp(node, PROP.insetT!, Math.floor(index / level.cols) * TILE)
        const texture = upload(index, current)
        ops.setImage(node, texture)
        ops.insertBefore(world, node, 0)
        mounted.set(index, { node, texture })
      }
      ops.setProp(world, PROP.translateX!, W / 2 - (cx - ox) * scale)
      ops.setProp(world, PROP.translateY!, H / 2 - (cy - oy) * scale)
      ops.setProp(world, PROP.scale!, scale)
    },
    /** Theme or state changed: a new palette for the tiles on screen. The indices are not touched. */
    setPalette: (c: Uint8Array) => {
      current = c
      ops.loadStyles(table(c))
      for (const [index, m] of mounted) {
        const texture = upload(index, c)
        ops.setImage(m.node, texture)
        ops.freeTexture(m.texture)
        m.texture = texture
      }
    }
  }
}

const rows: Array<Record<string, unknown>> = []
for (const n of counts) {
  log(`\n== ${n} stops, levels ${levels.join(",")}`)
  const features = data(n)
  const [cooked, cookMs] = timed(() => cook(layers, features, { levels, bounds, themes: palettes }))
  const light = palette(spec, cooked, "light")

  // Encode, then read every tile back the way PocketJS's fallback reader does.
  let roundTrip = { tiles: 0, equal: 0 }
  const stats = cooked.levels.map((level) => {
    const { bytes, stats } = encodeTileset(spec, level, light)
    level.tiles.forEach((tile, i) => {
      const back = readTile(spec, bytes, i)
      if (!back) return
      roundTrip.tiles++
      if (tile && Buffer.compare(back.subarray(1024), tile) === 0 && Buffer.compare(back.subarray(0, 1024), light) === 0) roundTrip.equal++
    })
    return stats
  })
  const total = stats.reduce((a, s) => a + s.bytes, 0)
  const row: Record<string, unknown> = {
    stops: n,
    cookMs,
    slots: cooked.slots.length,
    levels: stats,
    totalBytes: total,
    totalRgbaBytes: stats.reduce((a, s) => a + s.rgbaBytes, 0),
    roundTrip
  }
  log(stats.map((s) => `z${s.level}: ${s.textured}/${s.tiles} tiles, ${(s.bytes / 1024).toFixed(0)} KB`).join(" · "), `· total ${(total / 2 ** 20).toFixed(2)} MB · ${cooked.slots.length} slots · cooked in ${cookMs} ms`)

  if (n === counts[0]) {
    const level = cooked.levels.find((l) => l.level === 12)!
    const core = Core.make(modules, W, H)
    const view = viewer(core, cooked, level, light)
    // A camera on a whole level pixel, so the core's output can be compared with a plain palette lookup.
    const [cx, cy] = levelPixels(center[0], center[1], 12).map(Math.round) as [number, number]
    const size = TILE * 2 ** 12
    const lng = (cx / size) * 360 - 180
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * cy) / size))) * 180) / Math.PI
    view.setCamera(lng, lat, 12)
    core.ui.tick()
    const buildCalls = core.takeCalls()
    const [pixels, renderMs] = timed(() => core.ui.render().slice())
    writePng(`${here}shot-z12-light.png`, pixels, W, H)

    const expected = (clut: Uint8Array) => (sx: number, sy: number) => {
      const x = cx - W / 2 + sx - level.x0 * TILE
      const y = cy - H / 2 + sy - level.y0 * TILE
      const tile = level.tiles[Math.floor(y / TILE) * level.cols + Math.floor(x / TILE)]
      const slot = tile ? tile[(y % TILE) * TILE + (x % TILE)]! : 0
      return [clut[slot * 4]!, clut[slot * 4 + 1]!, clut[slot * 4 + 2]!] as const
    }
    const agreement = (got: Uint8Array, clut: Uint8Array) => {
      const want = expected(clut)
      let equal = 0
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const [r, g, b] = want(x, y)
          const at = (y * W + x) * 4
          if (got[at] === r && got[at + 1] === g && got[at + 2] === b) equal++
        }
      }
      return { pixels: W * H, equal }
    }

    // Theme: the same indices under the dark palette.
    const dark = palette(spec, cooked, "dark")
    const before = view.uploaded
    const [, themeMs] = timed(() => view.setPalette(dark))
    const themeCalls = core.takeCalls()
    const themeBytes = view.uploaded - before
    core.ui.tick()
    const darkPixels = core.ui.render().slice()
    writePng(`${here}shot-z12-dark.png`, darkPixels, W, H)

    // State: a route filter, as a palette. Then the honest comparison: the same state cooked in.
    const state = { selectedRoute: routeIds[0] }
    const filtered = palette(spec, cooked, "light", state)
    const [, stateMs] = timed(() => view.setPalette(filtered))
    core.ui.tick()
    const filteredPixels = core.ui.render().slice()
    writePng(`${here}shot-z12-route-filter.png`, filteredPixels, W, H)
    const exact = cook(layers, features, { levels: [12], bounds, themes: palettes, state })
    const exactPalette = palette(spec, exact, "light")
    const rgb = (c: Cooked, clut: Uint8Array, l: Level, i: number, p: number) => {
      const slot = l.tiles[i]?.[p] ?? 0
      return (clut[slot * 4]! << 16) | (clut[slot * 4 + 1]! << 8) | clut[slot * 4 + 2]!
    }
    let drawn = 0
    let wrong = 0
    const exactLevel = exact.levels[0]!
    for (let i = 0; i < level.tiles.length; i++) {
      for (let p = 0; p < TILE * TILE; p++) {
        const want = rgb(exact, exactPalette, exactLevel, i, p)
        const got = rgb(cooked, filtered, level, i, p)
        if (exactLevel.tiles[i]?.[p]) drawn++
        if (want !== got) wrong++
      }
    }

    row.core = {
      level: 12,
      residentTiles: view.resident,
      residentTextureBytes: view.resident * (1024 + TILE * TILE),
      buildCalls,
      renderMs,
      wasmMemoryMB: +(core.ui.exports.memory.buffer.byteLength / 2 ** 20).toFixed(1),
      // The core's pixels against a palette lookup of our own indices.
      light: agreement(pixels, light),
      dark: agreement(darkPixels, dark),
      theme: { calls: themeCalls, ms: themeMs, bytesUploaded: themeBytes },
      state: {
        ms: stateMs,
        // A hidden feature that was drawn over a visible one leaves a paper-coloured hole: the palette cannot bring back what was painted over.
        pixelsTheExactCookDraws: drawn,
        pixelsThatDiffer: wrong
      }
    }
    const paperRgb = Color.parse(cooked.slots[0]!.colours[0]!).slice(0, 3).join(",")
    log(JSON.stringify(row.core), `paper ${paperRgb}`)

    // A pan across the level at 2 px a frame: what one frame costs when it crosses a tile edge.
    view.setPalette(light)
    core.takeCalls()
    const pan = { frames: 0, maxCalls: 0, maxResidentTiles: 0, framesOverThreeCalls: 0 }
    const degreesPerPixel = 360 / (TILE * 2 ** 12)
    for (let f = 0; f < 600; f++) {
      view.setCamera(center[0] - 0.1 + f * 2 * degreesPerPixel, center[1] + 0.05 - f * degreesPerPixel, 12)
      core.ui.tick()
      const calls = Object.values(core.takeCalls()).reduce((a, b) => a + b, 0)
      pan.frames++
      pan.maxCalls = Math.max(pan.maxCalls, calls)
      pan.maxResidentTiles = Math.max(pan.maxResidentTiles, view.resident)
      if (calls > 3) pan.framesOverThreeCalls++
    }
    ;(row.core as Record<string, unknown>).pan = pan

    // Between levels: level 12 tiles shown at zoom 12.6.
    view.setCamera(center[0], center[1], 12.6)
    core.ui.tick()
    writePng(`${here}shot-z12.6-light.png`, core.ui.render(), W, H)
  }
  rows.push(row)
}

writeFileSync(`${here}results.json`, JSON.stringify({ pocketjs: "0.17.0", node: process.version, bounds, viewport: [W, H], rows }, null, 2) + "\n")
log(`\nwrote ${here}results.json`)
