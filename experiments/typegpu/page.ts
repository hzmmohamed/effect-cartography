/**
 * The demo's stop dots, compiled through TypeGPU, two ways:
 *
 *   ?mode=webgpu  WebGPU, on a canvas laid over the MapLibre map and drawn from MapLibre's render hook
 *   ?mode=tgl     TypeGPU's GLSL (via @typegpu/gl's generator) in a MapLibre custom layer, WebGL2
 *
 *   ?n=50000
 *   ?target=texture  (webgpu) draw to a texture and copy it into the overlay with a 2D context:
 *                    for headless Chromium, whose software WebGPU cannot present to a canvas
 *
 * Same scenarios and `window.__spike` shape as gpu-tiers/page.ts, so one
 * runner drives both pages. `evaluate` is extra: the compute pass against the
 * JavaScript fallback (Compute.ts).
 */
import "maplibre-gl/dist/maplibre-gl.css"
import { Compile, Expr, Layer, Runtime, Style, Theme } from "@stagemap/style"
import * as Effect from "effect/Effect"
import * as maplibregl from "maplibre-gl"
import { tgpu } from "typegpu"
import { center, generate, routeIds } from "../../apps/demo/src/data.ts"
import { palettes, type ThemeName } from "../../apps/demo/src/examples/palettes.ts"
import { selectedRoute, StopStatus } from "../../apps/demo/src/examples/staged/model.ts"
import * as Compute from "./Compute.ts"
import { bridge, compiled as program, dots } from "./demo.ts"
import * as Gl from "./Gl.ts"
import * as WebGpu from "./WebGpu.ts"

const q = new URLSearchParams(location.search)
const n = Number(q.get("n") ?? 50_000)
const mode = (q.get("mode") ?? "webgpu") as "webgpu" | "tgl"
const toTexture = q.get("target") === "texture"

const paper = Layer.background("paper", { color: Expr.theme("paper") })
const spec = Compile.compile(Style.make(paper), { transition: { duration: 0, delay: 0 } }).pipe(
  Effect.provideService(Theme.Theme, palettes.light),
  Effect.runSync
)
const net = generate(n)
const ids = net.stops.map((s) => s.properties.id)
const map = new maplibregl.Map({
  container: "map",
  style: spec.spec,
  center: [center[0], center[1]],
  zoom: 12,
  fadeDuration: 0,
  canvasContextAttributes: { antialias: false }
})
Runtime.attach(map, spec)
const ready = new Promise<void>((resolve) => map.once("load", () => resolve()))
const overlay = document.getElementById("overlay") as HTMLCanvasElement

interface Driver {
  load(): void
  filter(route: string | null): void
  theme(name: ThemeName): void
  select(id: string, on: boolean): void
  /** Resolves when the GPU has finished what was submitted (WebGPU only; WebGL has no such signal). */
  flushed(): Promise<void>
  drawn(): Promise<number>
  /** One frame drawn and finished on the GPU, outside requestAnimationFrame: what a frame costs below the 16.7 ms floor. */
  frame(): Promise<number>
  info: Record<string, unknown>
}

const tiers = { tiers: program.tiers, fields: program.fields, featureBytes: 0 }

const webgpuDriver = async (): Promise<Driver> => {
  const gpu = (navigator as any).gpu as GPU | undefined
  if (!gpu) throw new Error("navigator.gpu is missing: this browser has no WebGPU")
  const adapter = await gpu.requestAdapter()
  if (!adapter) throw new Error("navigator.gpu.requestAdapter() returned null: no WebGPU adapter")
  const device = await adapter.requestDevice()
  // a validation error would otherwise only show as a blank overlay
  device.addEventListener("uncapturederror", (e) => console.error(`WebGPU: ${(e as GPUUncapturedErrorEvent).error.message.slice(0, 500)}`))
  void device.lost.then((info) => console.error(`WebGPU device lost (${info.reason}): ${info.message.slice(0, 300)}`))
  const root = tgpu.initFromDevice({ device })
  const renderer = WebGpu.make(root, toTexture ? { texture: { width: 1, height: 1 } } : { canvas: overlay }, program, bridge, palettes.light)
  let counting: ((pixels: number) => void) | undefined
  let last: [ArrayLike<number>, number, number, number, number] | undefined
  /** Texture target: read the frame back, show it in the overlay, count what was drawn. */
  const readBack = async () => {
    const { width, height, data } = await renderer.readPixels()
    let drawn = 0
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3]!
      if (a === 0) continue
      drawn++
      // ImageData is not premultiplied
      data[i] = (data[i]! * 255) / a
      data[i + 1] = (data[i + 1]! * 255) / a
      data[i + 2] = (data[i + 2]! * 255) / a
    }
    overlay.width = width
    overlay.height = height
    overlay.getContext("2d")!.putImageData(new ImageData(data as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0)
    return drawn
  }
  map.addLayer({
    id: "camera-tap",
    type: "custom",
    // Draws nothing into MapLibre's context. It is here for the matrix, and so that the
    // overlay is drawn in the same task as the map: one frame, one camera.
    render: (_gl, args) => {
      const canvas = map.getCanvas()
      if (!toTexture && (overlay.width !== canvas.width || overlay.height !== canvas.height)) {
        overlay.width = canvas.width
        overlay.height = canvas.height
      }
      last = [args.defaultProjectionData.mainMatrix as unknown as ArrayLike<number>, map.getZoom(), canvas.clientWidth, canvas.clientHeight, canvas.width / canvas.clientWidth]
      renderer.draw(...last)
      if (counting && !toTexture) {
        // the WebGPU canvas holds this frame until the task ends: copy it out now
        const copy = new OffscreenCanvas(overlay.width, overlay.height).getContext("2d")!
        copy.drawImage(overlay, 0, 0)
        const px = copy.getImageData(0, 0, overlay.width, overlay.height).data
        let drawn = 0
        for (let i = 3; i < px.length; i += 4) if (px[i]! > 0) drawn++
        counting(drawn)
        counting = undefined
      }
    }
  })
  const info = adapter.info
  return {
    info: {
      ...tiers,
      backend: toTexture ? "webgpu, to a texture" : "webgpu, overlay canvas",
      adapter: { vendor: info.vendor, architecture: info.architecture, device: info.device, description: info.description, isFallbackAdapter: (info as any).isFallbackAdapter },
      preferredCanvasFormat: gpu.getPreferredCanvasFormat(),
      // the overlay's backing store has to follow MapLibre's: CSS pixels × devicePixelRatio
      devicePixelRatio,
      mapCanvas: [map.getCanvas().width, map.getCanvas().height],
      shaderBytes: renderer.wgsl.length
    },
    load: () => renderer.load(bridge.toColumns(net.stops)),
    filter: (route) => renderer.setState(selectedRoute.name, route),
    theme: (name) => {
      map.setPaintProperty("paper", "background-color", palettes[name].paper)
      renderer.setTheme(palettes[name])
    },
    select: (id, on) => renderer.setStatus(id, StopStatus.name, on ? "Selected" : "Idle"),
    flushed: () => renderer.flushed(),
    frame: async () => {
      const t0 = performance.now()
      renderer.draw(...last!)
      await renderer.flushed()
      return performance.now() - t0
    },
    drawn: () =>
      toTexture ? readBack() : new Promise<number>((resolve) => {
        counting = resolve
        map.triggerRepaint()
      })
  }
}

const tglDriver = (): Driver => {
  let renderer: Gl.Renderer | undefined
  let probe: ((gl: WebGL2RenderingContext) => void) | undefined
  map.addLayer({
    id: "stop-dots-typegpu-gl",
    type: "custom",
    onAdd: (_map, gl) => {
      renderer = Gl.make(gl as WebGL2RenderingContext, program, bridge, palettes.light)
    },
    render: (_gl, args) => {
      const canvas = map.getCanvas()
      renderer!.draw(args.defaultProjectionData.mainMatrix as unknown as ArrayLike<number>, map.getZoom(), canvas.clientWidth, canvas.clientHeight, canvas.width / canvas.clientWidth)
    }
  })
  map.addLayer({ id: "probe", type: "custom", render: (gl) => probe?.(gl as WebGL2RenderingContext) })
  return {
    info: { ...tiers, backend: "webgl2 (TypeGPU-generated GLSL)", shaderBytes: renderer!.glsl.vertex.length + renderer!.glsl.fragment.length },
    load: () => renderer!.load(bridge.toColumns(net.stops)),
    filter: (route) => renderer!.setState(selectedRoute.name, route),
    theme: (name) => {
      map.setPaintProperty("paper", "background-color", palettes[name].paper)
      renderer!.setTheme(palettes[name])
    },
    select: (id, on) => renderer!.setStatus(id, StopStatus.name, on ? "Selected" : "Idle"),
    flushed: () => Promise.resolve(),
    frame: async () => {
      const gl = map.getCanvas().getContext("webgl2")!
      const t0 = performance.now()
      map.redraw()
      // Reading a pixel waits for the GPU (Chrome's `gl.finish()` does not). Includes MapLibre's own frame, a background here.
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4))
      return performance.now() - t0
    },
    drawn: () =>
      new Promise<number>((resolve) => {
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
          resolve(w * h - Math.max(...counts.values()))
        }
        map.triggerRepaint()
      })
  }
}

let driver: Driver
const start = ready.then(async () => {
  driver = mode === "webgpu" ? await webgpuDriver() : tglDriver()
})

const idle = () =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timed out waiting for idle")), 60_000)
    map.once("idle", () => {
      clearTimeout(t)
      resolve()
    })
  })
/** Until MapLibre is idle and, on WebGPU, the GPU has finished the frame. */
const toIdle = async (act: () => void) => {
  const done = idle()
  const t0 = performance.now()
  act()
  map.triggerRepaint()
  await done
  await driver.flushed()
  return performance.now() - t0
}
const frame = () => new Promise<number>((r) => requestAnimationFrame(r))
const repeat = async (times: number, act: (i: number) => void) => {
  const out: Array<number> = []
  for (let i = 0; i < times; i++) out.push(await toIdle(() => act(i)))
  return { toIdleMs: out }
}

/** The compute pass against the interpreter: same features, same state, zoom and theme. */
const evaluate = async () => {
  const env: Compute.Env = { zoom: 12.5, state: { [selectedRoute.name]: routeIds[2]! }, palette: palettes.dark }
  const run = (layer: typeof Compute.js | typeof Compute.gpu, times: number) =>
    Effect.gen(function*() {
      const service = yield* Compute.StyleEvaluator
      const t0 = performance.now()
      const loaded = yield* service.load({ layer: dots, compiled: program, bridge }, net.stops)
      const loadMs = performance.now() - t0
      const runs: Array<Readonly<Record<string, number>>> = []
      let rows = new ArrayBuffer(0)
      for (let i = 0; i < times; i++) {
        const out = yield* loaded.evaluate(env)
        runs.push(out.ms)
        rows = out.rows
      }
      loaded.dispose()
      return { placement: service.placement, detail: service.detail, loadMs, runs, rows }
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.result, Effect.runPromise)
  const jsResult = await run(Compute.js, 3)
  const gpuResult = await run(Compute.gpu, 6)
  const strip = (r: any) => (r._tag === "Success" ? { ...r.success, rows: undefined } : { failed: String(r.failure?.reason ?? r.failure) })
  return {
    features: n,
    js: strip(jsResult),
    gpu: strip(gpuResult),
    agreement: jsResult._tag === "Success" && gpuResult._tag === "Success" ? Compute.compare(jsResult.success.rows, gpuResult.success.rows) : null
  }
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
  /** 30 frames, each timed until the GPU has finished it. */
  frameCost: async () => {
    const frameMs: Array<number> = []
    for (let i = 0; i < 30; i++) frameMs.push(await driver.frame())
    return { frameMs }
  },
  /** The picture the visual check compares (as in gpu-tiers): one selected stop, dark theme, z13. */
  pose: async () => {
    map.jumpTo({ center: [center[0], center[1]], zoom: 13 })
    driver.theme("dark")
    driver.filter(null)
    driver.select(ids[40]!, true)
    await toIdle(() => {})
    await toIdle(() => {})
    // with a texture target this also copies the frame into the overlay, for the screenshot
    return { drawn: [await driver.drawn()] }
  },
  evaluate
}

declare global {
  interface Window {
    __spike: { start: Promise<void>; run(name: string): Promise<unknown>; info(): unknown; drawn(): Promise<number> }
  }
}
window.__spike = { start, run: (name) => scenarios[name]!(), info: () => driver.info, drawn: () => driver.drawn() }
