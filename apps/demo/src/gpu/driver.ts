// The demo's transit style on one map, compiled for MapLibre or for the gpu
// target, with every action timed to `idle`. The GPU tab, the headless
// benchmark and the remote runner all drive this, so they measure the same code.
import { Gpu as GpuPick, Maplibre, PickService } from "@stagemap/pick"
import { Compile, Gpu, Runtime, Target } from "@stagemap/style"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as maplibregl from "maplibre-gl"
import { center, generate, type Network, routeIds } from "../data.ts"
import { palettes, type ThemeName } from "../examples/palettes.ts"
import { routes, selectedRoute, StopStatus, stops } from "../examples/staged/model.ts"
import { transit } from "../examples/staged/style.ts"

export type Renderer = "maplibre" | "gpu"
export type Instancing = "auto" | "on" | "off"

export interface Config {
  readonly target: Renderer
  readonly instanced: Instancing
  readonly n: number
  /**
   * Benchmarks only: MapLibre's label fade. Its default (300 ms) delays
   * `idle` after any change to a symbol layer, including a state change the
   * labels read while they are hidden below their minzoom, so it would hide
   * the data layers' own cost. Interactive pages leave it unset.
   */
  readonly fadeDuration?: number
  /** gpu target: build columns in a Web Worker (default) or on the main thread. */
  readonly worker?: boolean
  /** gpu target: hand the stops to MapLibre only from the labels' minzoom (default) or at once. */
  readonly defer?: boolean
}

/** Where a load's main-thread time went, in ms. */
export interface LoadBreakdown {
  /** Columns on the main thread: the whole build, or (worker) packing plus assembling the reply. */
  readonly columnsMs: number
  /** Columns in the worker (not main thread); 0 without one. */
  readonly workerMs: number
  /** Handing the columns to WebGL. */
  readonly uploadMs: number
  /** MapLibre's copy of the data (serialised for its worker); `undefined`: not handed over yet. */
  readonly handoffMs: number | undefined
  /** Sources whose MapLibre copy waits for its layers' zoom range. */
  readonly waiting: ReadonlyArray<string>
  /** Per layer: where its columns were built, and why not in the worker. */
  readonly where: ReadonlyArray<string>
}

export interface Timing {
  readonly ms: number
  /** Long tasks (> 50 ms) on this page while the action ran, and the longest. */
  readonly longTasks: number
  readonly longestMs: number
}

/** The target for a config: MapLibre GL JS 6, or the gpu target over it. */
export const targetOf = (c: Pick<Config, "target" | "instanced">): Target.Target =>
  c.target === "gpu" ? Target.gpu({ instanced: c.instanced === "auto" ? "auto" : c.instanced === "on" }) : Target.maplibreGL(6)

export const compile = (c: Pick<Config, "target" | "instanced">, theme: ThemeName, route: string | null = null) =>
  Compile.compileSync(transit, palettes[theme], {
    target: targetOf(c),
    transition: { duration: 0, delay: 0 },
    state: { selectedRoute: route }
  })

// Long tasks, observed for the whole page; each action reads the ones that started during it.
const tasks: Array<PerformanceEntry> = []
let observer: PerformanceObserver | undefined
try {
  observer = new PerformanceObserver((list) => tasks.push(...list.getEntries()))
  observer.observe({ type: "longtask", buffered: false })
} catch { /* not supported */ }

export interface Driver {
  readonly map: maplibregl.Map
  readonly live: Runtime.Live
  readonly config: Config
  readonly net: Network
  readonly ids: ReadonlyArray<string>
  /** Resolves once the style has loaded (data not yet set). */
  readonly ready: Promise<void>
  compiled(): Compile.Compiled
  load(): Promise<Timing>
  filter(route: string | null): Promise<Timing>
  theme(name: ThemeName): Promise<Timing>
  instancing(mode: Instancing): Promise<Timing>
  /** Set one stop's status (null: back to Idle for the previous one). */
  select(id: string | null): Promise<Timing>
  hover(id: string | null): Promise<Timing>
  /** The stop under a pixel of the map, through the PickService for this target. */
  pick(x: number, y: number): Option.Option<PickService.Picked>
  /** 90 frames of panning: the gaps between frames, in ms. */
  pan(): Promise<ReadonlyArray<number>>
  /** The picture the pixel comparison uses: z13, dark theme, every route, one selected stop. */
  pose(): Promise<void>
  /** Pixels that differ from the most common colour in the next frame: 0 means nothing was drawn. */
  drawn(): Promise<number>
  /** The last load's breakdown, from the gpu layers' stats; `undefined` on the MapLibre target. */
  breakdown(): LoadBreakdown | undefined
  dispose(): void
}

export const create = (container: HTMLElement, config: Config): Driver => {
  const net = generate(config.n)
  const ids = net.stops.map((s) => s.properties.id)
  let theme: ThemeName = "light"
  let route: string | null = null
  let instanced = config.instanced
  let current = compile(config, theme)
  // the label fade stays at MapLibre's default unless a benchmark asks (see Config.fadeDuration)
  const map = new maplibregl.Map({
    ...(config.fadeDuration === undefined ? {} : { fadeDuration: config.fadeDuration }),
    container,
    style: current.spec as maplibregl.StyleSpecification,
    center: [center[0], center[1]],
    zoom: 12,
    canvasContextAttributes: { antialias: false }
  })
  const gpu = config.target === "gpu"
  const worker = gpu && config.worker !== false
    ? new Worker(new URL("./columns.worker.ts", import.meta.url), { type: "module" })
    : undefined
  const live = Runtime.attach(map as unknown as Runtime.MapLike, current, {
    columns: worker && Gpu.Worker.client(worker),
    deferMaplibreData: config.defer !== false
  })
  const ready = new Promise<void>((resolve) => map.once("load", () => resolve()))
  // the gpu layers don't survive a lost context (Host.ts): say so, so a benchmark knows its frames are empty
  map.getCanvas().addEventListener("webglcontextlost", () => console.warn(`[gpu] WebGL context lost (${config.target}, ${config.n} stops)`))

  const service = Effect.runSync(
    Effect.gen(function*() {
      return yield* PickService.PickService
    }).pipe(Effect.provide(
      config.target === "gpu"
        ? GpuPick.layer(live, { layers: ["stop-dots"], radius: 32 })
        : Maplibre.layer(map as unknown as Maplibre.MapLike, live, { layers: ["stop-dots"] })
    ))
  )

  const idle = () =>
    new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timed out waiting for idle")), 60_000)
      map.once("idle", () => {
        clearTimeout(t)
        resolve()
      })
    })
  const timed = async (act: () => void, label?: string): Promise<Timing> => {
    await ready
    // start in a task of our own, so the long-task count is this action's, not the caller's
    await new Promise((r) => setTimeout(r, 0))
    const done = idle()
    if (label) performance.mark(`${label}:start`) // trace windows (scripts/profile-gpu-load.ts)
    const t0 = performance.now()
    act()
    map.triggerRepaint()
    await done
    // columns still in the worker: the map went idle on the old ones; wait for the upload and its frame
    if (live.gpu?.building) {
      await live.gpu.settled()
      const again = idle()
      map.triggerRepaint()
      await again
    }
    const ms = performance.now() - t0
    if (label) performance.mark(`${label}:end`)
    tasks.push(...(observer?.takeRecords() ?? [])) // entries not delivered to the callback yet
    // tasks that overlap the action (the one that ran it started before t0)
    const mine = tasks.filter((e) => e.startTime + e.duration >= t0)
    return { ms, longTasks: mine.length, longestMs: mine.reduce((m, e) => Math.max(m, e.duration), 0) }
  }
  const restyle = () => {
    current = compile({ target: config.target, instanced }, theme, route)
    live.restyle(current)
  }

  let selected: string | null = null
  let hovered: string | null = null
  const statusOf = (id: string) => (id === selected ? StopStatus.Selected : id === hovered ? StopStatus.Hovered : StopStatus.Idle)
  const refresh = (...xs: Array<string | null>) => {
    for (const id of xs) if (id) live.setStatus(stops, id, statusOf(id))
  }

  let probe: ((gl: WebGL2RenderingContext) => void) | undefined
  const frame = () => new Promise<number>((r) => requestAnimationFrame(r))

  return {
    map,
    live,
    config,
    net,
    ids,
    ready,
    compiled: () => current,
    load: () =>
      timed(() => {
        live.setDataUnchecked(routes, net.routes)
        live.setDataUnchecked(stops, net.stops)
      }, "stagemap-load"),
    filter: (r) =>
      timed(() => {
        route = r
        live.setState(selectedRoute, r)
      }),
    theme: (name) =>
      timed(() => {
        theme = name
        restyle()
      }),
    instancing: (mode) =>
      timed(() => {
        instanced = mode
        restyle()
      }),
    select: (id) =>
      timed(() => {
        const prev = selected
        selected = id
        refresh(prev, id)
      }),
    hover: (id) =>
      timed(() => {
        const prev = hovered
        hovered = id
        refresh(prev, id)
      }),
    pick: (x, y) => {
      const p = map.unproject([x, y])
      return Effect.runSync(service.pick({ point: { lng: p.lng, lat: p.lat }, zoom: map.getZoom(), pixel: { x, y } }).pipe(
        Effect.orElseSucceed(() => Option.none())
      ))
    },
    pan: async () => {
      await ready
      const gaps: Array<number> = []
      let prev = await frame()
      for (let i = 0; i < 90; i++) {
        map.panBy([6, 2], { animate: false })
        const now = await frame()
        gaps.push(now - prev)
        prev = now
      }
      return gaps
    },
    pose: async () => {
      map.jumpTo({ center: [center[0], center[1]], zoom: 13 })
      theme = "dark"
      route = null
      live.setState(selectedRoute, null)
      restyle()
      const prev = selected
      selected = ids[40] ?? null
      refresh(prev, selected)
      await timed(() => {})
      await timed(() => {})
    },
    drawn: () =>
      new Promise<number>((resolve) => {
        if (!map.getLayer("drawn-probe")) {
          map.addLayer({ id: "drawn-probe", type: "custom", render: (gl) => probe?.(gl as WebGL2RenderingContext) })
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
          resolve(w * h - Math.max(...counts.values()))
        }
        map.triggerRepaint()
      }),
    breakdown: () => {
      const g = live.gpu
      if (!g) return undefined
      const ups = g.stats.uploads
      const sum = (f: (u: Gpu.Upload) => number | undefined) => ups.reduce((a, u) => a + (f(u) ?? 0), 0)
      const handoffs = g.maplibre.handoffs
      return {
        columnsMs: sum((u) => u.buildMs),
        workerMs: sum((u) => u.workerMs),
        uploadMs: sum((u) => u.uploadMs),
        handoffMs: handoffs.length ? handoffs.reduce((a, h) => a + h.ms, 0) : undefined,
        waiting: g.maplibre.waiting,
        where: ups.map((u) => `${u.layer}: ${u.where}${u.reason ? ` (${u.reason})` : ""}`)
      }
    },
    dispose: () => {
      worker?.terminate()
      map.remove()
    }
  }
}

/** A route that exists, for filters: alternates with "all routes". */
export const routeFor = (i: number): string | null => (i % 2 ? null : routeIds[i % routeIds.length]!)
