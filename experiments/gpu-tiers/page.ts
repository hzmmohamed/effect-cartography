/**
 * One layer (the demo's stop dots), three ways to keep it up to date:
 *
 *   ?mode=maplibre       the staged style compiled to MapLibre, theme by `Runtime.restyle` (setStyle + diff): today's path
 *   ?mode=maplibre-diff  same, but a theme switch sends only the paint properties whose compiled value changed
 *   ?mode=gpu            the layer compiled to a shader (Glsl.ts), drawn in a MapLibre custom layer;
 *                        state, status and theme are uniforms and texels
 *
 *   ?n=50000  ?vis=paint|filter (MapLibre modes: how `visibleWhen` is lowered)
 */
import "maplibre-gl/dist/maplibre-gl.css"
import { Compile, Expr, Layer, Runtime, Style, Theme } from "@stagemap/style"
import * as Effect from "effect/Effect"
import * as maplibregl from "maplibre-gl"
import { center, generate, routeIds } from "../../apps/demo/src/data.ts"
import { palettes, type ThemeName } from "../../apps/demo/src/examples/palettes.ts"
import { stopDots } from "../../apps/demo/src/examples/staged/kit.ts"
import { selectedRoute, StopStatus, stops } from "../../apps/demo/src/examples/staged/model.ts"
import { compileCircle } from "./Glsl.ts"
import * as Renderer from "./Renderer.ts"

const q = new URLSearchParams(location.search)
const n = Number(q.get("n") ?? 50_000)
const mode = (q.get("mode") ?? "gpu") as "maplibre" | "maplibre-diff" | "gpu"
const vis = q.get("vis") === "filter" ? "filter" : "paint"

const paper = Layer.background("paper", { color: Expr.theme("paper") })
const dots = stopDots.layers.find((l) => l.id === "stop-dots") as Layer.Layer
const style = mode === "gpu" ? Style.make(paper) : Style.make(paper, dots)

const build = (theme: ThemeName) =>
  Compile.compile(style, { transition: { duration: 0, delay: 0 }, visibleWhen: vis }).pipe(
    Effect.provideService(Theme.Theme, palettes[theme]),
    Effect.runSync
  )

const net = generate(n)
const ids = net.stops.map((s) => s.properties.id)
let compiled = build("light")
const map = new maplibregl.Map({
  container: "map",
  style: compiled.spec,
  center: [center[0], center[1]],
  zoom: 12,
  fadeDuration: 0,
  canvasContextAttributes: { antialias: false }
})
const live = Runtime.attach(map, compiled)
const ready = new Promise<void>((resolve) => map.once("load", () => resolve()))

const idle = () =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timed out waiting for idle")), 60_000)
    map.once("idle", () => {
      clearTimeout(t)
      resolve()
    })
  })
const toIdle = async (act: () => void) => {
  const done = idle()
  const t0 = performance.now()
  act()
  map.triggerRepaint()
  await done
  return performance.now() - t0
}
const frame = () => new Promise<number>((r) => requestAnimationFrame(r))

interface Driver {
  load(): void
  filter(route: string | null): void
  theme(name: ThemeName): void
  select(id: string, on: boolean): void
  info?: unknown
}

const maplibreDriver = (): Driver => ({
  load: () => live.setData(stops, net.stops),
  filter: (route) => live.setState(selectedRoute, route),
  theme: (name) => {
    const next = build(name)
    if (mode === "maplibre") live.restyle(next)
    else {
      // The compiler made both specs, so the changed properties are a plain comparison away;
      // the sources (and their inline GeoJSON) are never looked at.
      const before = new Map(compiled.spec.layers.map((l) => [l.id, l]))
      for (const layer of next.spec.layers) {
        const paint = (layer as any).paint ?? {}
        const old = (before.get(layer.id) as any)?.paint ?? {}
        for (const key of Object.keys(paint)) {
          if (JSON.stringify(paint[key]) !== JSON.stringify(old[key])) map.setPaintProperty(layer.id, key as any, paint[key])
        }
      }
    }
    compiled = next
  },
  select: (id, on) => live.setStatus(stops, id, on ? StopStatus.Selected : StopStatus.Idle)
})

const gpuDriver = (): Driver => {
  const program = compileCircle(dots, { instanced: q.get("instanced") !== "0" })
  let renderer: Renderer.Renderer | undefined
  map.addLayer({
    id: "stop-dots-gpu",
    type: "custom",
    onAdd: (_map, gl) => {
      renderer = Renderer.make(gl as WebGL2RenderingContext, program, palettes.light)
    },
    render: (_gl, args) => {
      const canvas = map.getCanvas()
      renderer!.draw(args.defaultProjectionData.mainMatrix as unknown as ArrayLike<number>, map.getZoom(), canvas.clientWidth, canvas.clientHeight, canvas.width / canvas.clientWidth)
    }
  })
  return {
    info: { tiers: program.tiers, attributes: program.attributes.map((a) => `${a.name}:${a.kind}`), vertexShaderBytes: program.vertex.length },
    load: () => renderer!.load(Renderer.toColumns(program, net.stops, "id")),
    filter: (route) => renderer!.setState(selectedRoute.name, route),
    theme: (name) => {
      map.setPaintProperty("paper", "background-color", palettes[name].paper)
      renderer!.setTheme(palettes[name])
    },
    select: (id, on) => renderer!.setStatus(id, StopStatus.name, on ? "Selected" : "Idle")
  }
}

let driver: Driver
const start = ready.then(() => {
  driver = mode === "gpu" ? gpuDriver() : maplibreDriver()
})

const repeat = async (times: number, act: (i: number) => void) => {
  const out: Array<number> = []
  for (let i = 0; i < times; i++) out.push(await toIdle(() => act(i)))
  return { toIdleMs: out }
}

const scenarios: Record<string, () => Promise<unknown>> = {
  load: async () => ({ toIdleMs: [await toIdle(() => driver.load())] }),
  filter: () => repeat(6, (i) => driver.filter(i % 2 ? null : routeIds[i % routeIds.length]!)),
  theme: () => repeat(6, (i) => driver.theme(i % 2 ? "light" : "dark")),
  select: () => {
    let last: string | undefined
    return repeat(20, (i) => {
      if (last) driver.select(last, false)
      driver.select(last = ids[(i * 7919) % ids.length]!, true)
    })
  },
  /** 90 frames of panning at z12 with every stop in view or near it. */
  pan: async () => {
    const gaps: Array<number> = []
    let prev = await frame()
    for (let i = 0; i < 90; i++) {
      map.panBy([6, 2], { animate: false })
      const now = await frame()
      gaps.push(now - prev)
      prev = now
    }
    return { gaps }
  },
  /** The picture the visual check compares: one route, one selected stop, dark theme, z13. */
  pose: async () => {
    map.jumpTo({ center: [center[0], center[1]], zoom: 13 })
    driver.theme("dark")
    driver.filter(null)
    driver.select(ids[40]!, true)
    await toIdle(() => {})
    await toIdle(() => {})
    return {}
  }
}

/**
 * How many pixels differ from the background, read back from the frame the map
 * just drew (a custom layer on top, so it works in every mode). A blank
 * result means the renderer drew nothing on this GPU: its timings are void.
 */
let probe: ((gl: WebGL2RenderingContext) => void) | undefined
const drawn = () =>
  new Promise<number>((resolve) => {
    if (!map.getLayer("probe")) {
      map.addLayer({ id: "probe", type: "custom", render: (gl) => probe?.(gl as WebGL2RenderingContext) })
    }
    probe = (gl) => {
      probe = undefined
      const w = gl.drawingBufferWidth
      const h = gl.drawingBufferHeight
      const px = new Uint8Array(w * h * 4)
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px)
      const counts = new Map<number, number>()
      for (let i = 0; i < px.length; i += 4) {
        const k = (px[i]! << 16) | (px[i + 1]! << 8) | px[i + 2]!
        counts.set(k, (counts.get(k) ?? 0) + 1)
      }
      const background = Math.max(...counts.values())
      resolve(w * h - background)
    }
    map.triggerRepaint()
  })

declare global {
  interface Window {
    __spike: { start: Promise<void>; run(name: string): Promise<unknown>; info(): unknown; drawn(): Promise<number> }
  }
}
window.__spike = { start, run: (name) => scenarios[name]!(), info: () => driver.info ?? null, drawn }
