// Wiring a backend pipeline to a map: one protocol (`stagemap-backends://`), whose
// TileService is rebuilt from `pipeline` when the choice changes.
import { Compile, Runtime } from "@stagemap/style"
import { Backend, type Compose, Protocol, TileCache, type TileService, Vector } from "@stagemap/tiles"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import type { StyleSpecification } from "maplibre-gl"
import * as maplibregl from "maplibre-gl"
import { palettes, type ThemeName } from "../examples/palettes.ts"
import { onServer, style } from "../split/style.ts"
import { type Choice, pipeline, type Primary, tierFor } from "./pipeline.ts"

export const SCHEME = "stagemap-backends"
/** The Cache API store tiles are kept in; "Clear cache" deletes it. */
export const CACHE = "stagemap-backends"

/** One tile as the page saw it. */
export interface TileRecord {
  readonly key: string
  readonly ms: number
  readonly ok: boolean
  readonly servedBy?: string
  readonly cache?: "hit" | "miss" | "off"
  readonly fellBack: ReadonlyArray<string>
  readonly attempts: number
  readonly shared: boolean
  readonly bytes: number
  readonly error?: string
}

let current: ManagedRuntime.ManagedRuntime<TileService.TileService, never> | undefined
const listeners = new Set<(r: TileRecord) => void>()

/** Raw tiles (the XYZ backend) carry no derived fields: the bridge computes these on the main thread. */
const clientDerivations = { stops: Compile.compileSync(style, palettes.light).sources.get("stops")!.derivations }

let registered = false
const register = () => {
  if (registered) return
  registered = true
  Protocol.register(maplibregl, {
    scheme: SCHEME,
    run: (effect, signal) => {
      if (!current) return Promise.reject(new Error("no backend selected"))
      return current.runPromise(effect, { signal })
    },
    clientDerivations: () => clientDerivations
  })
}

const record = (e: Compose.Event): TileRecord => {
  const key = `${e.request.source}/${e.request.z}/${e.request.x}/${e.request.y}`
  if (Exit.isSuccess(e.outcome)) {
    const t = e.outcome.value
    return { key, ms: e.ms, ok: true, ...t.via, bytes: t.bytes.byteLength }
  }
  const interrupted = Exit.hasInterrupts(e.outcome)
  return { key, ms: e.ms, ok: false, fellBack: [], attempts: 0, shared: false, bytes: 0, error: interrupted ? "aborted" : String(e.outcome.cause) }
}

/** Make `choice` the pipeline behind the protocol. The previous runtime is disposed. */
export const use = (choice: Choice) => {
  register()
  const backend = pipeline(choice, (e) => {
    const r = record(e)
    listeners.forEach((l) => l(r))
  })
  const old = current
  current = ManagedRuntime.make(Backend.layer(backend).pipe(Layer.provide(TileCache.cacheStorage(CACHE))))
  void old?.dispose()
  return backend
}

export const clearCache = () => (typeof caches === "undefined" ? Promise.resolve(false) : caches.delete(CACHE))

export interface Config {
  readonly primary: Primary
  readonly dataset: number
  readonly theme: ThemeName
}

export const compileFor = (c: Config): Compile.Compiled => {
  const tier = tierFor(c.primary)
  const compiled = Compile.compileSync(tier === "prestyled" ? onServer.client : style, palettes[c.theme], { transition: { duration: 0, delay: 0 } })
  const url = (source: string) => `${SCHEME}://${source}/{z}/{x}/{y}?tier=${tier}&dataset=${c.dataset}`
  return Vector.vectorize(compiled, {
    stops: { url: url("stops"), layers: ["stops", "stop-clusters"], maxzoom: 14 },
    routes: { url: url("routes"), layers: ["routes"], maxzoom: 14 }
  })
}

/** Network bytes since `since`, from Resource Timing: what actually crossed the wire (Cache API hits cross nothing). */
export const networkBytes = (since: number) => {
  let bytes = 0, requests = 0
  for (const e of performance.getEntriesByType("resource") as Array<PerformanceResourceTiming>) {
    if (e.startTime < since || !/\/(backends|tiles|xyz)\//.test(e.name)) continue
    bytes += e.encodedBodySize
    requests++
  }
  return { bytes, requests }
}
if (typeof performance !== "undefined") performance.setResourceTimingBufferSize?.(100_000)

export interface BackendMap {
  readonly map: maplibregl.Map
  readonly config: Config
  readonly tiles: ReadonlyArray<TileRecord>
  resetTiles(): void
  setTheme(theme: ThemeName): void
  spec(): StyleSpecification
  dispose(): void
}

export const createBackendMap = (
  container: HTMLElement,
  init: { center: [number, number]; zoom: number; fadeDuration?: number },
  config: Config
): BackendMap => {
  let cfg = config
  let compiled = compileFor(config)
  const tiles: Array<TileRecord> = []
  const listen = (r: TileRecord) => tiles.push(r)
  listeners.add(listen)
  const map = new maplibregl.Map({ container, style: compiled.spec as StyleSpecification, ...init })
  const live = Runtime.attach(map, compiled)
  return {
    map,
    get config() {
      return cfg
    },
    tiles,
    resetTiles: () => {
      tiles.length = 0
    },
    setTheme(theme) {
      cfg = { ...cfg, theme }
      compiled = compileFor(cfg)
      live.restyle(compiled) // the tile URLs don't change: no tile is requested again
    },
    spec: () => compiled.spec as StyleSpecification,
    dispose() {
      listeners.delete(listen)
      map.remove()
    }
  }
}
