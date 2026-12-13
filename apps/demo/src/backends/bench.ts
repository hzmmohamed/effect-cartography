/**
 * Browser benchmark for the Backends page: per backend and dataset, time to
 * MapLibre `idle` on a first load with an empty cache (cold), then on a second
 * map with the Cache API filled (warm), with the bytes that crossed the network.
 * Used by the page's "Run" button and by scripts/browser-bench-backends.ts.
 */
import type { Map } from "maplibre-gl"
import { center } from "../data.ts"
import { clearCache, createBackendMap, networkBytes, use } from "./controller.ts"
import type { Primary } from "./pipeline.ts"

export interface Row {
  readonly primary: Primary
  readonly stops: number
  readonly zoom: number
  readonly phase: "cold" | "warm"
  readonly loadMs: number
  /** Response bodies over the network (Resource Timing `encodedBodySize`), and how many requests. */
  readonly bytes: number
  readonly requests: number
  readonly tiles: number
  readonly hits: number
  readonly servedBy: Readonly<Record<string, number>>
  readonly tileMedianMs: number
  readonly error?: string
}

export interface Config {
  readonly cases: ReadonlyArray<{ readonly stops: number; readonly zoom: number }>
  readonly primaries: ReadonlyArray<Primary>
  readonly stage: HTMLElement
  readonly onProgress?: (msg: string) => void
}

/** Per-step limit: a step that takes longer fails its row, not the run. */
const STEP_MS = 20_000

const within = <A>(p: Promise<A>, ms: number, what: string) =>
  new Promise<A>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms / 1000} s: ${what}`)), ms)
    p.then((a) => (clearTimeout(t), resolve(a)), (e) => (clearTimeout(t), reject(e)))
  })

const median = (xs: ReadonlyArray<number>) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : 0)

/** The live and XYZ servers build their index per dataset on first use; do that before timing, as a running server would have. */
const prewarm = async (stops: number) => {
  await Promise.all([
    fetch(`/tiles/stops/0/0/0.pbf?tier=prestyled&dataset=${stops}`),
    fetch(`/tiles/routes/0/0/0.pbf?tier=prestyled&dataset=${stops}`),
    fetch(`/xyz/${stops}/stops/0/0/0.pbf`),
    fetch(`/xyz/${stops}/routes/0/0/0.pbf`)
  ]).catch(() => undefined)
}

/** One load on a fresh map: time to idle, bytes and tiles. `stage` gets the map's element. */
export const load = async (stage: HTMLElement, primary: Primary, stops: number, zoom: number, phase: "cold" | "warm"): Promise<Row> => {
  const el = document.createElement("div")
  el.style.cssText = "width:800px;height:500px"
  stage.replaceChildren(el)
  let m: ReturnType<typeof createBackendMap> | undefined
  try {
    const t0 = performance.now()
    // fadeDuration 0: idle isn't held by the 300 ms label fade, but labels are re-placed every frame (docs/ideas.md)
    m = createBackendMap(el, { center: [center[0], center[1]], zoom, fadeDuration: 0 }, { primary, dataset: stops, theme: "light" })
    const map: Map = m.map
    // `load` and the first `idle` can fire in the same frame: listen for idle from inside load
    await within(new Promise<void>((r) => map.once("load", () => map.once("idle", () => r()))), STEP_MS, "initial load")
    const loadMs = performance.now() - t0
    const net = networkBytes(t0)
    const ok = m.tiles.filter((t) => t.ok)
    const servedBy: Record<string, number> = {}
    for (const t of ok) servedBy[t.servedBy!] = (servedBy[t.servedBy!] ?? 0) + 1
    return {
      primary, stops, zoom, phase, loadMs, bytes: net.bytes, requests: net.requests, tiles: ok.length,
      hits: ok.filter((t) => t.cache === "hit").length, servedBy, tileMedianMs: median(ok.map((t) => t.ms))
    }
  } catch (e) {
    return { primary, stops, zoom, phase, loadMs: 0, bytes: 0, requests: 0, tiles: 0, hits: 0, servedBy: {}, tileMedianMs: 0, error: String(e) }
  } finally {
    m?.dispose()
  }
}

/** Before a backend's cold load: an empty cache and a fresh pipeline (no archive header, TileJSON or index read yet). */
export const prepare = async (primary: Primary, stops: number) => {
  await prewarm(stops)
  await clearCache()
  use({ primary, cache: true, outage: () => false })
}

/** One untimed load first: the first map of a page pays for shader compilation and JIT warm-up. */
export const warmUp = async (stage: HTMLElement) => {
  const el = document.createElement("div")
  el.style.cssText = "width:800px;height:500px"
  stage.replaceChildren(el)
  use({ primary: "live", cache: false, outage: () => false })
  // fadeDuration 0: idle isn't held by the 300 ms label fade, but labels are re-placed every frame (docs/ideas.md)
  const m = createBackendMap(el, { center: [center[0], center[1]], zoom: 13, fadeDuration: 0 }, { primary: "live", dataset: 10_000, theme: "light" })
  await within(new Promise<void>((r) => m.map.once("load", () => m.map.once("idle", () => r()))), STEP_MS, "warm-up").catch(() => undefined)
  m.dispose()
}

export const run = async (config: Config): Promise<Array<Row>> => {
  const rows: Array<Row> = []
  await warmUp(config.stage)
  for (const { stops, zoom } of config.cases) {
    for (const primary of config.primaries) {
      await prepare(primary, stops)
      for (const phase of ["cold", "warm"] as const) {
        const what = `${primary} · ${stops.toLocaleString()} stops · z${zoom} · ${phase}`
        config.onProgress?.(what)
        const row = await load(config.stage, primary, stops, zoom, phase)
        rows.push(row)
        if (row.error) config.onProgress?.(`${what}: FAILED: ${row.error}`)
      }
    }
  }
  config.stage.replaceChildren()
  return rows
}
