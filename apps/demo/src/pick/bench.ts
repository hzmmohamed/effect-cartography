/**
 * Browser benchmark for the Pick page. Per data size, camera and implementation:
 * - main-thread time per pointer move (the handler, measured around itself, and
 *   the highlight change when an answer arrives later), and long tasks;
 * - hover latency: pointer event → highlight, for a stream of moves 16 ms apart;
 * - agreement with `queryRenderedFeatures` (filtered by `Runtime.isVisible`) at
 *   random points, with and without a route filter hiding features;
 * - pick tiles: bytes and the time to make them.
 * Used by the page's "Run" button and by scripts/browser-bench-pick.ts.
 */
import { Features, Maplibre, type PickService, PickTile } from "@stagemap/pick"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { center } from "../data.ts"
import { createPickMap, type Impl, impls, type PickMap } from "./controller.ts"
import { pickLayers, spec, tier } from "./spec.ts"

export interface Agreement {
  readonly points: number
  /** Points where MapLibre or the implementation found something. */
  readonly hit: number
  /** Both found something, but not the same feature. */
  readonly differ: number
  readonly onlyMaplibre: number
  readonly onlyImpl: number
  /** Mismatches where the pointer was near the edge of either circle (1.5 px, or 10% of a big circle's reach). */
  readonly nearEdge: number
  readonly examples: ReadonlyArray<string>
}

export interface Row {
  readonly impl: Impl
  readonly stops: number
  readonly zoom: number
  readonly egress: PickService.Egress
  readonly moves: number
  readonly handlerMedianMs: number
  readonly handlerP95Ms: number
  readonly handlerMaxMs: number
  /** Chromium coarsens performance.now() to 0.1 ms without cross-origin isolation: the mean over many moves is finer. */
  readonly handlerMeanMs: number
  readonly replyMedianMs: number
  readonly latencyMedianMs: number
  readonly latencyP95Ms: number
  readonly completed: number
  readonly superseded: number
  readonly longTasks: number
  readonly agreement?: Agreement | undefined
  readonly agreementFiltered?: Agreement | undefined
  readonly tiles: number
  readonly tileBytesMean: number
  readonly tileBytesMax: number
  readonly tileMakeMedianMs: number
  readonly tileDecodeMedianMs: number
  readonly truncated: number
  readonly error?: string
}

export interface Config {
  readonly cases: ReadonlyArray<{ readonly stops: number; readonly zoom: number }>
  readonly impls?: ReadonlyArray<Impl>
  /** Random points per agreement check. */
  readonly points: number
  readonly moves: number
  readonly stage: HTMLElement
  readonly onProgress?: (msg: string) => void
}

const W = 800, H = 500

const within = <A>(p: Promise<A>, ms: number, what: string) =>
  new Promise<A>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms / 1000} s: ${what}`)), ms)
    p.then((a) => (clearTimeout(t), resolve(a)), (e) => (clearTimeout(t), reject(e)))
  })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const q = (xs: ReadonlyArray<number>, p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]! : 0)
const mean = (xs: ReadonlyArray<number>) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const idle = (m: PickMap) => within(new Promise<void>((r) => m.map.once("idle", () => r())), 30_000, "waiting for idle")

/** Seeded points inside the canvas, away from its edges. */
const points = (n: number, seed: number) => {
  let s = seed
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647)
  return Array.from({ length: n }, () => ({ x: 10 + rand() * (W - 20), y: 10 + rand() * (H - 20) }))
}

/** Move the pointer through MapLibre's own event path: a DOM event on the canvas. */
const moveTo = (m: PickMap, x: number, y: number) => {
  const r = m.map.getCanvas().getBoundingClientRect()
  m.map.getCanvas().dispatchEvent(new MouseEvent("mousemove", { clientX: r.left + x, clientY: r.top + y, bubbles: true }))
}

const agreement = async (m: PickMap, n: number, seed: number): Promise<Agreement> => {
  const zoom = m.map.getZoom()
  let hit = 0, differ = 0, onlyMaplibre = 0, onlyImpl = 0, nearEdge = 0
  const examples: Array<string> = []
  for (const p of points(n, seed)) {
    const ll = m.map.unproject([p.x, p.y])
    const query = { point: { lng: ll.lng, lat: ll.lat }, zoom, pixel: p, layers: pickLayers }
    const truth = Maplibre.pickSync(m.map as unknown as Maplibre.MapLike, m.live, query)
    const got = Option.getOrUndefined(await within(Effect.runPromise(m.service.pick(query)), 10_000, "a pick"))
    if (!truth && !got) continue
    hit++
    if (truth && got && truth.layer === got.layer && truth.id === got.id) continue
    if (truth && got) differ++
    else if (truth) onlyMaplibre++
    else onlyImpl++
    // where was the pointer relative to each circle: inside, or near its edge? Near is within 1.5 px,
    // or 10% of the reach for big circles (a pick tile evaluates the reach up to ⅛ zoom away: ±9%)
    const describe = (f: PickService.Picked | undefined) => {
      if (!f) return { text: "-", edge: false }
      const rendered = m.map.queryRenderedFeatures([[p.x - 80, p.y - 80], [p.x + 80, p.y + 80]], { layers: [f.layer] }).find((r) => r.id === f.id)
      const layer = spec.layers.find((l) => l.id === f.layer)
      if (!rendered || rendered.geometry.type !== "Point" || !layer) return { text: `${f.layer}:${f.id}`, edge: false }
      const c = m.map.project(rendered.geometry.coordinates as [number, number])
      const d = Math.hypot(c.x - p.x, c.y - p.y)
      const reach = Number(Features.evaluate(layer.reach, zoom, rendered.properties))
      return { text: `${f.layer}:${f.id} (${d.toFixed(1)} of ${reach.toFixed(1)} px)`, edge: Math.abs(d - reach) < Math.max(1.5, 0.1 * reach) }
    }
    const a = describe(truth), b = describe(got)
    if (a.edge || b.edge) nearEdge++
    if (examples.length < 6) examples.push(`maplibre ${a.text} vs ${b.text}`)
  }
  return { points: n, hit, differ, onlyMaplibre, onlyImpl, nearEdge, examples }
}

export const run = async (config: Config): Promise<Array<Row>> => {
  const rows: Array<Row> = []
  for (const { stops: n, zoom } of config.cases) {
    for (const impl of config.impls ?? impls.map(([i]) => i)) {
      const what = `${impl} · ${n.toLocaleString()} stops · z${zoom}`
      config.onProgress?.(what)
      const el = document.createElement("div")
      el.style.cssText = `width:${W}px;height:${H}px`
      config.stage.replaceChildren(el)
      let m: PickMap | undefined
      let step = "load"
      try {
        // fadeDuration 0: idle isn't held by the 300 ms label fade, but labels are re-placed every frame (docs/ideas.md)
        m = await within(createPickMap(el, { center: [center[0], center[1]], zoom, fadeDuration: 0 }, { impl, dataset: n }), 60_000, "tile index")
        const map = m.map
        await within(new Promise<void>((r) => map.once("load", () => map.once("idle", () => r()))), 60_000, "initial load")

        if (impl === "tiles-local" || impl === "tiles-http") {
          step = "prefetch"
          const b = map.getBounds()
          const want = Math.min(24, PickTile.covering(String(n), tier, { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() }, zoom).length)
          const t0 = performance.now()
          while (m.readings.tiles.length < want && performance.now() - t0 < 30_000) await sleep(50)
          config.onProgress?.(`${what}: ${m.readings.tiles.length} pick tiles in ${Math.round(performance.now() - t0)} ms`)
        }
        const tiles = [...m.readings.tiles]

        step = "hover"
        m.reset()
        const long: Array<number> = []
        const observer = new PerformanceObserver((list) => list.getEntries().forEach((e) => long.push(e.duration)))
        try {
          observer.observe({ type: "longtask", buffered: false })
        } catch { /* not supported */ }
        // a sweep across the map through the centre, 16 ms apart (a 60 Hz pointer)
        for (let i = 0; i < config.moves; i++) {
          const t = i / config.moves
          moveTo(m, 40 + t * (W - 80), H / 2 + Math.sin(t * 12) * 60)
          await sleep(16)
        }
        await sleep(500)
        observer.disconnect()
        const r = m.readings

        let agree: Agreement | undefined, filtered: Agreement | undefined
        if (impl !== "maplibre") {
          step = "agreement"
          m.hover.leave()
          agree = await agreement(m, config.points, 7)
          step = "agreement (route filter)"
          m.selectRoute("R3")
          await idle(m).catch(() => {})
          filtered = await agreement(m, config.points, 11)
          m.selectRoute(null)
        }
        rows.push({
          impl,
          stops: n,
          zoom,
          egress: m.service.egress,
          moves: r.moves,
          handlerMedianMs: q(r.handlerMs, 0.5),
          handlerP95Ms: q(r.handlerMs, 0.95),
          handlerMaxMs: Math.max(0, ...r.handlerMs),
          handlerMeanMs: mean(r.handlerMs),
          replyMedianMs: q(r.replyMs, 0.5),
          latencyMedianMs: q(r.latencyMs, 0.5),
          latencyP95Ms: q(r.latencyMs, 0.95),
          completed: r.latencyMs.length,
          superseded: m.hover.superseded,
          longTasks: long.length,
          agreement: agree,
          agreementFiltered: filtered,
          tiles: tiles.length,
          tileBytesMean: Math.round(mean(tiles.map((t) => t.bytes))),
          tileBytesMax: Math.max(0, ...tiles.map((t) => t.bytes)),
          tileMakeMedianMs: q(tiles.map((t) => t.loadMs), 0.5),
          tileDecodeMedianMs: q(tiles.map((t) => t.decodeMs), 0.5),
          truncated: tiles.reduce((s, t) => s + t.truncated, 0)
        })
      } catch (e) {
        rows.push({
          impl, stops: n, zoom, egress: m?.service.egress ?? "nothing", moves: 0, handlerMedianMs: 0, handlerP95Ms: 0, handlerMaxMs: 0, handlerMeanMs: 0,
          replyMedianMs: 0, latencyMedianMs: 0, latencyP95Ms: 0, completed: 0, superseded: 0, longTasks: 0, tiles: 0,
          tileBytesMean: 0, tileBytesMax: 0, tileMakeMedianMs: 0, tileDecodeMedianMs: 0, truncated: 0, error: `${step}: ${String(e)}`
        })
        config.onProgress?.(`${what}: FAILED at ${step}: ${String(e)}`)
      } finally {
        m?.dispose()
      }
    }
  }
  config.stage.replaceChildren()
  return rows
}
