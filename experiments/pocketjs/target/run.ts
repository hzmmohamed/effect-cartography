/**
 * Toy 1: the demo style (paper, route casings, route lines, stop dots) lowered
 * to PocketJS and drawn by PocketJS's own core (the published wasm build, in
 * Node; no browser, no GPU).
 *
 *   node pocketjs/target/run.ts [--n 600,2000,10000]
 *
 * Writes target/results.json and target/shot-*.png (480×272, the PSP's screen).
 */
import { Evaluate } from "@stagemap/style"
import { writeFileSync } from "node:fs"
import * as Color from "../../../packages/style/src/internal/color.ts"
import * as Core from "../lib/core.ts"
import { load, log, writePng } from "../lib/node.ts"
import { center, data, layers, palettes, routeIds, variants } from "./demo.ts"
import { levelPixels, lower, type Plan } from "./Lower.ts"
import { build } from "./Scene.ts"

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? fallback : process.argv[i + 1]!
}
const counts = arg("n", "600,2000,10000").split(",").map(Number)
const here = new URL("./", import.meta.url).pathname
const W = 480
const H = 272

const modules = await load()
const ms = (f: () => void) => {
  const t = performance.now()
  f()
  return +(performance.now() - t).toFixed(2)
}
const median = (xs: Array<number>) => xs.sort((a, b) => a - b)[xs.length >> 1]!

const rows: Array<Record<string, unknown>> = []
let report: Plan["report"] | undefined

for (const n of counts) {
  log(`\n== ${n} stops`)
  const core = Core.make(modules, W, H)
  const features = data(n)
  const options = { level: 12, center, width: W, height: H, variants }
  let plan!: Plan
  const lowerMs = ms(() => plan = lower(core.spec, layers, features, { ...options, palette: palettes.light }))
  if (n === counts[0]) report = plan.report
  let scene!: ReturnType<typeof build>
  const buildMs = ms(() => scene = build(core, plan))
  const buildCalls = core.takeCalls()
  scene.setCamera(center[0], center[1], 12)
  const firstTick = ms(() => core.ui.tick())
  const frame = () => {
    const tick = ms(() => core.ui.tick())
    const render = ms(() => core.ui.render())
    return { tick, render }
  }
  const steady = Array.from({ length: 5 }, frame)
  const row: Record<string, unknown> = {
    stops: n,
    nodes: plan.report.nodes,
    records: plan.report.records,
    tableBytes: plan.report.tableBytes,
    lowerMs,
    buildMs,
    buildCalls: Object.values(buildCalls).reduce((a, b) => a + b, 0),
    firstTickMs: firstTick,
    renderMs: median(steady.map((f) => f.render)),
    wasmMemoryMB: +(core.ui.exports.memory.buffer.byteLength / 2 ** 20).toFixed(1)
  }
  const shot = (name: string) => n === counts[0] && writePng(`${here}shot-${name}.png`, core.ui.render(), W, H)
  shot("z12-light")

  // Parity: where a stop's box overlaps no other stop's, the pixel the core drew at its centre is the colour
  // stagemap's evaluator gives that stop, and the core's hit test returns that stop.
  const dots = layers.find((l) => l.id === "stop-dots")!
  const stopColor = (properties: Readonly<Record<string, unknown>>, status: string, palette = palettes.light) =>
    Color.parse(String(Evaluate.node(dots.paint["circle-color"]!, { zoom: 12, properties, palette, status: { status } })))
  const pixels = core.ui.render()
  const onScreen = features.stops!.map((ft) => {
    const [x, y] = levelPixels((ft.geometry.coordinates as [number, number])[0], (ft.geometry.coordinates as [number, number])[1], 12)
    return { ft, sx: W / 2 + x - plan.origin[0], sy: H / 2 + y - plan.origin[1] }
  }).filter((s) => s.sx >= 8 && s.sy >= 8 && s.sx < W - 8 && s.sy < H - 8)
  const parity = { onScreen: onScreen.length, isolated: 0, pixelAgrees: 0, pickAgrees: 0 }
  const isolated: Array<(typeof onScreen)[number]> = []
  if (n <= 2000) {
    for (const a of onScreen) {
      if (onScreen.some((b) => b !== a && Math.abs(b.sx - a.sx) < 9 && Math.abs(b.sy - a.sy) < 9)) continue
      isolated.push(a)
      parity.isolated++
      const [r, g, b] = stopColor(a.ft.properties, "Idle")
      const at = (Math.round(a.sy) * W + Math.round(a.sx)) * 4
      if (pixels[at] === r && pixels[at + 1] === g && pixels[at + 2] === b) parity.pixelAgrees++
      if (scene.pick(Math.round(a.sx), Math.round(a.sy)) === `stops/${String(a.ft.properties.id)}`) parity.pickAgrees++
    }
  }
  row.parity = parity
  core.takeCalls()

  // Camera: pan and a fractional zoom inside the level.
  const cameraMs = ms(() => scene.setCamera(center[0] + 0.01, center[1], 12.6))
  row.camera = { calls: core.takeCalls(), setMs: cameraMs, ...frame() }
  shot("z12.6-light")
  scene.setCamera(center[0], center[1], 12)

  // State: a route filter.
  const stateMs = ms(() => scene.setState({ selectedRoute: routeIds[2] }))
  row.state = { calls: core.takeCalls(), setMs: stateMs, ...frame() }
  shot("route-filter")
  scene.setState({ selectedRoute: null })
  core.ui.tick()
  core.takeCalls()

  // Status: hover one stop, select another; the core tweens the variant on its own clock.
  // Hover a stop that stands alone and whose hover colour differs from its idle one, so the centre pixel shows the tween.
  const differs = (s: (typeof onScreen)[number]) => stopColor(s.ft.properties, "Idle").join() !== stopColor(s.ft.properties, "Hovered").join()
  const hover = (isolated.find(differs) ?? onScreen.find(differs)!).ft
  const select = onScreen.find((s) => s.ft !== hover)!.ft
  const coords = hover.geometry.coordinates as [number, number]
  scene.setCamera(coords[0], coords[1], 12.9)
  core.ui.tick()
  core.takeCalls()
  const statusMs = ms(() => {
    scene.setHovered(`stops/${String(hover.properties.id)}`)
    scene.setSelected(`stops/${String(select.properties.id)}`, true)
  })
  const statusCalls = core.takeCalls()
  const centre = () => Array.from(core.ui.render().subarray((H / 2 * W + W / 2) * 4, (H / 2 * W + W / 2) * 4 + 3))
  const tween: Array<Array<number>> = []
  const hashes: Array<string> = []
  for (let f = 0; f < 12; f++) {
    core.ui.tick()
    hashes.push(core.ui.drawHash().toString(16))
    tween.push(centre())
  }
  row.status = {
    calls: statusCalls,
    setMs: statusMs,
    // The hovered stop sits at the screen centre: its pixel, frame by frame, with no JavaScript between frames.
    tween: tween.map((c) => c.join(",")),
    framesUntilStill: hashes.findIndex((h, i) => i > 0 && h === hashes[i - 1]),
    endsAtEvaluatorColour: isolated.length ? tween.at(-1)!.join(",") === stopColor(hover.properties, "Hovered").slice(0, 3).join(",") : null,
    ...frame()
  }
  shot("status")

  // Theme: does a newly loaded table reach live nodes on its own?
  const dark = lower(core.spec, layers, features, { ...options, palette: palettes.dark })
  const before = Core.fnv1a(core.ui.render())
  core.ops.loadStyles(dark.table)
  core.ui.tick()
  const tableAlone = Core.fnv1a(core.ui.render())
  core.ops.loadStyles(plan.table)
  core.ui.tick()
  core.takeCalls()
  const themeMs = ms(() => scene.setTheme(dark))
  const themeCalls = core.takeCalls()
  for (let f = 0; f < 12; f++) core.ui.tick()
  // `restyleAll` re-points every node at its record after the load; if the pixels match, the load alone was enough.
  const viaTheme = Core.fnv1a(core.ui.render())
  scene.restyleAll()
  core.ui.tick()
  row.theme = {
    tableAloneChangesPixels: tableAlone !== before,
    tableAloneEqualsFullRestyle: viaTheme === Core.fnv1a(core.ui.render()) && viaTheme === tableAlone,
    calls: themeCalls,
    setMs: themeMs,
    ...frame()
  }
  shot("dark")

  // Level change: lower again at the next level and rebuild the tree.
  const relevelMs = ms(() => {
    scene.destroy()
    const next = lower(core.spec, layers, features, { ...options, level: 13, palette: palettes.dark })
    scene = build(core, next)
    scene.setCamera(center[0], center[1], 13)
    core.ui.tick()
  })
  row.relevel = { ms: relevelMs, ...frame() }
  shot("z13-dark")
  rows.push(row)
  log(JSON.stringify(row))
}

writeFileSync(`${here}results.json`, JSON.stringify({ pocketjs: "0.17.0", node: process.version, viewport: [W, H], report, rows }, null, 2) + "\n")
log(`\nwrote ${here}results.json`)
