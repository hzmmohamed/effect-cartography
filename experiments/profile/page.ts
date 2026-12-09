/**
 * The page the profiler drives: the demo's staged transit style on one map,
 * with each interaction as a function on `window.__p`. The runner starts a
 * trace, calls one, stops the trace.
 *
 *   ?n=50000          stops
 *   ?vis=paint|filter how `visibleWhen` on state is lowered
 *   ?fade=300         label fade in ms. MapLibre's default is 300; the repo's
 *                     benchmarks use 0, which makes MapLibre place every label
 *                     again on every frame (style.ts: `forceFullPlacement ||= fadeDuration === 0`)
 *   ?dev=1            MapLibre's unminified worker too
 */
import "maplibre-gl/dist/maplibre-gl.css"
import * as maplibregl from "maplibre-gl"
import type { Map } from "maplibre-gl"
import { center, generate, routeIds } from "../../apps/demo/src/data.ts"
import { createStaged } from "../../apps/demo/src/examples/staged/controller.ts"

const q = new URLSearchParams(location.search)
const n = Number(q.get("n") ?? 50_000)
const vis = q.get("vis") === "filter" ? "filter" : "paint"
const fade = Number(q.get("fade") ?? 300)
if (q.get("dev") === "1") maplibregl.setWorkerUrl(new URL("../node_modules/maplibre-gl/dist/maplibre-gl-worker-dev.mjs", import.meta.url).href)

const idle = (map: Map, ms = 30_000) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timed out waiting for idle")), ms)
    map.once("idle", () => {
      clearTimeout(t)
      resolve()
    })
  })

const toIdle = async (map: Map, act: () => void) => {
  const done = idle(map)
  const t0 = performance.now()
  act()
  map.triggerRepaint()
  await done
  return performance.now() - t0
}

/** Wait until nothing is loading or fading; `idle` may have fired already, so look first. */
const settle = async () => {
  for (let i = 0; i < 600; i++) {
    await frame()
    if (map.loaded() && !map.isMoving() && !(map as any)._repaint && !(map as any).style?._placementDirty && !(map as any)._styleDirty && !(map as any)._sourcesDirty) return
  }
}

const frame = () => new Promise<number>((r) => requestAnimationFrame(r))

const net = generate(n)
const ids = net.stops.map((s) => s.properties.id)
const c = createStaged(document.getElementById("map")!, { center: [center[0], center[1]], zoom: 12, fadeDuration: fade }, vis)
const map = c.map

// main-thread JS inside each MapLibre frame, measured around Map._render
const renders: Array<number> = []
const inner = (map as any)._render.bind(map)
;(map as any)._render = (t: number) => {
  const t0 = performance.now()
  const out = inner(t)
  renders.push(performance.now() - t0)
  return out
}

const ready = new Promise<void>((resolve) => map.once("load", () => resolve()))

/** Drive `frames` animation frames, one camera change per frame; report frame gaps and render JS per frame. */
const animate = async (frames: number, step: (i: number) => void) => {
  renders.length = 0
  const gaps: Array<number> = []
  let last = await frame()
  for (let i = 0; i < frames; i++) {
    step(i)
    const now = await frame()
    gaps.push(now - last)
    last = now
  }
  const renderMs = [...renders]
  await settle()
  return { gaps, renderMs }
}

const repeat = async (times: number, act: (i: number) => void) => {
  const out: Array<number> = []
  for (let i = 0; i < times; i++) out.push(await toIdle(map, () => act(i)))
  return { toIdleMs: out }
}

const scenarios = {
  /** GeoJSON in, to the first idle: derive, index, tile, bucket, upload, draw. */
  load: async () => ({ toIdleMs: [await toIdle(map, () => c.setData(net))] }),
  /** Frames with nothing changing: what one redraw costs. */
  redraw: () => animate(90, () => map.triggerRepaint()),
  /** Pan at z12 (no labels), 6 px a frame: new tiles arrive now and then. */
  pan12: async () => {
    map.jumpTo({ center: [center[0], center[1]], zoom: 12 })
    await settle()
    return animate(120, () => map.panBy([6, 2], { animate: false }))
  },
  /** Pan at z14.5 (labels placed and collided). */
  pan14: async () => {
    map.jumpTo({ center: [center[0], center[1]], zoom: 14.5 })
    await settle()
    return animate(120, () => map.panBy([6, 2], { animate: false }))
  },
  /** Zoom from 11 to 15 in 120 frames: every integer zoom loads a new tile pyramid level. */
  zoom: async () => {
    map.jumpTo({ center: [center[0], center[1]], zoom: 11 })
    await settle()
    return animate(120, (i) => map.jumpTo({ zoom: 11 + (4 * (i + 1)) / 120 }))
  },
  /** App state read by `visibleWhen`: one route, then all, … */
  filter: async () => {
    map.jumpTo({ center: [center[0], center[1]], zoom: 12 })
    await settle()
    return repeat(6, (i) => c.selectRoute(i % 2 ? null : routeIds[i % routeIds.length]!))
  },
  theme: () => repeat(6, (i) => c.setTheme(i % 2 ? "light" : "dark")),
  /** Status through feature-state. */
  select: () => repeat(20, (i) => c.selectStop(ids[(i * 7919) % ids.length]!)),
  /** The runner moves the real mouse; this only sets the camera. */
  hoverPrep: async () => {
    map.jumpTo({ center: [center[0], center[1]], zoom: 13 })
    await settle()
    renders.length = 0
    return {}
  },
  hoverDone: async () => {
    const renderMs = [...renders]
    await settle()
    return { renderMs }
  }
}

declare global {
  interface Window {
    __p: { ready: Promise<void>; poke(): Promise<void>; run(name: string): Promise<unknown>; n: number; vis: string }
  }
}
window.__p = {
  ready,
  // a round trip to the GeoJSON worker, so the profiler has started there before the part that counts
  poke: () => (map.getSource("routes") as maplibregl.GeoJSONSource).getBounds().then(() => {}, () => {}),
  n,
  vis,
  run: (name) => (scenarios as Record<string, () => Promise<unknown>>)[name]!()
}
