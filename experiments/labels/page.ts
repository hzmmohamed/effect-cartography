/**
 * Stop dots and their labels, with the collision decided two ways:
 *
 *   ?mode=collide      MapLibre places and collides labels on the main thread (today)
 *   ?mode=precomputed  every stop carries `lz`, the zoom its label first fits at (Precompute.ts);
 *                      the layer filters on it and tells MapLibre not to collide
 *
 *   ?n=50000  ?fade=300 (MapLibre's default; 0 is what the repo's benchmarks use)  ?dev=1
 */
import "maplibre-gl/dist/maplibre-gl.css"
import { Compile, Expr, Layer, Runtime, Source, Style, Theme } from "@stagemap/style"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as maplibregl from "maplibre-gl"
import { center, generate } from "../../apps/demo/src/data.ts"
import { palettes } from "../../apps/demo/src/examples/palettes.ts"
import { GLYPHS } from "../../apps/demo/src/examples/staged/style.ts"
import { labelZooms } from "./Precompute.ts"

const q = new URLSearchParams(location.search)
const n = Number(q.get("n") ?? 50_000)
const mode = q.get("mode") === "precomputed" ? "precomputed" : "collide"
const fade = Number(q.get("fade") ?? 300)
if (q.get("dev") === "1") maplibregl.setWorkerUrl(new URL("../node_modules/maplibre-gl/dist/maplibre-gl-worker-dev.mjs", import.meta.url).href)

const stops = Source.geojson("stops", {
  schema: Schema.Struct({ id: Schema.String, name: Schema.String, riders: Schema.Number, lz: Schema.Number }),
  geometry: "Point",
  idField: "id"
})

const style = Style.make(
  Layer.background("paper", { color: Expr.theme("paper") }),
  Layer.circle("stop-dots", stops, () => ({ radius: 3, color: Expr.theme("ink"), strokeColor: Expr.theme("halo"), strokeWidth: 0.5 })),
  Layer.symbol("stop-labels", stops, (stop) => ({
    text: stop.name,
    font: ["Open Sans Semibold"],
    textSize: 11,
    textOffset: [0, 1.2],
    textAnchor: "top",
    textColor: Expr.theme("ink"),
    haloColor: Expr.theme("halo"),
    haloWidth: 1.5,
    minzoom: 14,
    ...(mode === "precomputed"
      ? { allowOverlap: true, filter: Expr.not(Expr.gt(stop.lz, Expr.zoom)) }
      : {})
  }))
).pipe(Style.withGlyphs(GLYPHS))

const compiled = Compile.compile(style, { transition: { duration: 0, delay: 0 } }).pipe(
  Effect.provideService(Theme.Theme, palettes.light),
  Effect.runSync
)
if (mode === "precomputed") {
  // nothing else collides with these labels either: skip the collision index altogether
  const labels = compiled.spec.layers.find((l) => l.id === "stop-labels") as any
  labels.layout["text-ignore-placement"] = true
}
if (mode === "collide") {
  // the same priority the precomputed placement uses, so both modes prefer the same stops
  const labels = compiled.spec.layers.find((l) => l.id === "stop-labels") as any
  labels.layout["symbol-sort-key"] = ["-", 0, ["get", "riders"]]
}

const net = generate(n)
const t0 = performance.now()
// 11 px text: about 6.3 px a character wide and 14 px tall, hung 13 px below the point, 2 px of padding
const lz = labelZooms(net.stops.map((s) => s.geometry.coordinates), {
  minZoom: 14,
  maxZoom: 17,
  priority: (i) => net.stops[i]!.properties.riders,
  box: (i) => {
    const half = (net.stops[i]!.properties.name.length * 6.3) / 2 + 2
    return [-half, 11, half, 29]
  }
})
const precomputeMs = performance.now() - t0
const features = net.stops.map((s, i) => ({
  geometry: s.geometry,
  properties: { id: s.properties.id, name: s.properties.name, riders: s.properties.riders, lz: lz[i]! }
}))

const map = new maplibregl.Map({ container: "map", style: compiled.spec, center: [center[0], center[1]], zoom: 14.5, fadeDuration: fade })
const live = Runtime.attach(map, compiled)

const renders: Array<number> = []
const inner = (map as any)._render.bind(map)
;(map as any)._render = (t: number) => {
  const s = performance.now()
  const out = inner(t)
  renders.push(performance.now() - s)
  return out
}

const frame = () => new Promise<number>((r) => requestAnimationFrame(r))
const settle = async () => {
  let quiet = 0
  for (let i = 0; i < 900 && quiet < 5; i++) {
    await frame()
    quiet = map.loaded() && !map.isMoving() && !(map as any)._repaint && !(map as any).style?._placementDirty && !(map as any)._styleDirty && !(map as any)._sourcesDirty ? quiet + 1 : 0
  }
}
const ready = new Promise<void>((resolve) => map.once("load", () => resolve())).then(async () => {
  live.setDataUnchecked(stops, features as any)
  await new Promise((r) => map.once("idle", r))
  await settle()
})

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

const scenarios: Record<string, () => Promise<unknown>> = {
  pan: async () => {
    map.jumpTo({ center: [center[0], center[1]], zoom: 14.5 })
    await settle()
    return animate(120, () => map.panBy([6, 2], { animate: false }))
  },
  zoom: async () => {
    map.jumpTo({ center: [center[0], center[1]], zoom: 14 })
    await settle()
    return animate(120, (i) => map.jumpTo({ zoom: 14 + (2.9 * (i + 1)) / 120 }))
  },
  /** How many labels are on screen, and how many overlap another one, at a few zooms. */
  census: async () => {
    const out: Array<unknown> = []
    for (const zoom of [14, 14.5, 14.99, 15.5, 16.5]) {
      map.jumpTo({ center: [center[0], center[1]], zoom })
      await settle()
      await new Promise((r) => setTimeout(r, fade + 100))
      await settle()
      const shown = map.queryRenderedFeatures({ layers: ["stop-labels"] })
      const seen = new Set<string>()
      const boxes: Array<[number, number, number, number]> = []
      for (const f of shown) {
        const id = String(f.properties.id)
        if (seen.has(id)) continue
        seen.add(id)
        const p = map.project((f.geometry as any).coordinates)
        const half = (String(f.properties.name).length * 6.3) / 2
        boxes.push([p.x - half, p.y + 13, p.x + half, p.y + 27])
      }
      let overlapping = 0
      for (let i = 0; i < boxes.length; i++) {
        for (let j = 0; j < boxes.length; j++) {
          if (i !== j && boxes[i]![0] < boxes[j]![2] && boxes[i]![2] > boxes[j]![0] && boxes[i]![1] < boxes[j]![3] && boxes[i]![3] > boxes[j]![1]) {
            overlapping++
            break
          }
        }
      }
      out.push({ zoom, labels: boxes.length, overlapping })
    }
    return out
  }
}

declare global {
  interface Window {
    __labels: { ready: Promise<void>; run(name: string): Promise<unknown>; precomputeMs: number; placedByZoom: Record<number, number> }
  }
}
const placedByZoom: Record<number, number> = {}
for (const z of lz) placedByZoom[z] = (placedByZoom[z] ?? 0) + 1
window.__labels = { ready, run: (name) => scenarios[name]!(), precomputeMs, placedByZoom }
