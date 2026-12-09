/**
 * Browser benchmark for the Split page: for each placement and tier, time to
 * MapLibre `idle` on the initial load and after each jump to a nearby point,
 * plus what the tiles cost on the way. Used by the page's "Run" button and by
 * scripts/browser-bench-split.ts.
 */
import type { Map } from "maplibre-gl"
import { center } from "../data.ts"
import { clientCost, createSplitMap, type Placement, type Tier, warm } from "./controller.ts"

export interface Row {
  readonly placement: Placement
  /** `"-"` for the GeoJSON baseline, which has no tiers. */
  readonly tier: Tier | "-"
  readonly stops: number
  readonly zoom: number
  /** Tile index built before the map is created (per dataset, not per map). */
  readonly warmMs: number
  readonly loadMs: number
  readonly panMedianMs: number
  readonly panP90Ms: number
  readonly pans: number
  readonly themeMs: number
  /** Tiles requested by a theme switch. */
  readonly themeRefetches: number
  readonly tiles: number
  readonly aborted: number
  readonly bytesPerTile: number
  /** Round trip per tile as the bridge saw it (transport, cutting, client-side derivation). */
  readonly tileMedianMs: number
  readonly clientMedianMs: number
  readonly styleBytes: number
  readonly perFeatureNodes: number
  /** Set when a step timed out or threw; the numbers are then zero. */
  readonly error?: string
}

const failed = {
  warmMs: 0, loadMs: 0, panMedianMs: 0, panP90Ms: 0, pans: 0, themeMs: 0, themeRefetches: 0, tiles: 0, aborted: 0,
  bytesPerTile: 0, tileMedianMs: 0, clientMedianMs: 0, styleBytes: 0, perFeatureNodes: 0
}

export interface Config {
  /** Stop count and zoom pairs to run every placement and tier at. */
  readonly cases: ReadonlyArray<{ readonly stops: number; readonly zoom: number }>
  readonly rounds: number
  readonly stage: HTMLElement
  readonly placements?: ReadonlyArray<Placement>
  readonly onProgress?: (msg: string) => void
}

/** Per-step limit: a step that takes longer fails its row rather than the run. */
const STEP_MS = 15_000

const within = <A>(p: Promise<A>, ms: number, what: string) =>
  new Promise<A>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms / 1000} s: ${what}`)), ms)
    p.then((a) => (clearTimeout(t), resolve(a)), (e) => (clearTimeout(t), reject(e)))
  })

const idle = (map: Map) => within(new Promise<void>((r) => map.once("idle", () => r())), STEP_MS, "waiting for idle")

const timed = async (map: Map, act: () => void) => {
  const done = idle(map)
  const t0 = performance.now()
  act()
  map.triggerRepaint()
  await done
  return performance.now() - t0
}

const quantile = (xs: ReadonlyArray<number>, q: number) => {
  if (xs.length === 0) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(s.length * q))]!
}
const mean = (xs: ReadonlyArray<number>) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

type Combo = { readonly placement: Placement; readonly tier: Tier; readonly label: Tier | "-" }

export const combos = (placements: ReadonlyArray<Placement>): Array<Combo> =>
  placements.flatMap((placement): Array<Combo> =>
    placement === "geojson"
      ? [{ placement, tier: "derived", label: "-" }]
      : (["raw", "derived", "prestyled"] as const).map((tier) => ({ placement, tier, label: tier }))
  )

/** Jumps of ~0.03° east, alternating north and south: ≈ 700 px at z14 (all new tiles), ≈ 175 px at z12. */
const jumps = (rounds: number): Array<[number, number]> =>
  Array.from({ length: rounds }, (_, i) => [center[0] - 0.1 + (i + 1) * 0.03, center[1] + (i % 2 ? 0.02 : -0.02)])

export const run = async (config: Config): Promise<Array<Row>> => {
  const rows: Array<Row> = []
  for (const { stops: n, zoom } of config.cases) {
    for (const { placement, tier, label } of combos(config.placements ?? ["geojson", "main", "worker", "http"])) {
      const what = `${placement} · ${label} · ${n.toLocaleString()} stops · z${zoom}`
      config.onProgress?.(what)
      const el = document.createElement("div")
      el.style.cssText = "width:800px;height:500px"
      config.stage.replaceChildren(el)
      let m: ReturnType<typeof createSplitMap> | undefined
      let step = "warm"
      try {
        const warmMs = await within(warm(placement, n, tier), 30_000, "building the index")
        step = "load"
        const t0 = performance.now()
        // fadeDuration 0: idle isn't held by the 300 ms label fade, but labels are re-placed every frame (docs/ideas.md)
        const map = (m = createSplitMap(el, { center: [center[0], center[1]], zoom, fadeDuration: 0 }, {
          placement,
          tier,
          dataset: n,
          theme: "light"
        })).map
        // `load` and the first `idle` can fire in the same frame: listen for idle from inside load
        await within(new Promise<void>((r) => map.once("load", () => map.once("idle", () => r()))), STEP_MS, "initial load")
        const loadMs = performance.now() - t0

        step = "jump"
        const pans: Array<number> = []
        for (const c of jumps(config.rounds)) pans.push(await timed(map, () => map.jumpTo({ center: c })))
        const ok = m.tiles.filter((t) => t.outcome === "ok")
        const aborted = m.tiles.filter((t) => t.outcome === "aborted").length

        step = "theme"
        m.resetTiles()
        const themeMs = await timed(map, () => m!.setTheme("dark"))
        const themeRefetches = m.tiles.length
        const cost = clientCost(m.config)

        rows.push({
          placement,
          tier: label,
          stops: n,
          zoom,
          warmMs,
          loadMs,
          panMedianMs: quantile(pans, 0.5),
          panP90Ms: quantile(pans, 0.9),
          pans: pans.length,
          themeMs,
          themeRefetches,
          tiles: ok.length,
          aborted,
          bytesPerTile: Math.round(mean(ok.map((t) => t.bytes))),
          tileMedianMs: quantile(ok.map((t) => t.ms), 0.5),
          clientMedianMs: quantile(ok.map((t) => t.clientMs), 0.5),
          styleBytes: cost.bytes,
          perFeatureNodes: cost.perFeatureNodes
        })
      } catch (e) {
        // record it and move on: one stuck combination must not stall the run
        const pending = m?.tiles.filter((t) => t.outcome !== "ok").length ?? 0
        rows.push({ ...failed, placement, tier: label, stops: n, zoom, error: `${step}: ${String(e)} (${pending} tiles not ok)` })
        config.onProgress?.(`${what}: FAILED at ${step}: ${String(e)}`)
      } finally {
        m?.dispose()
      }
    }
  }
  config.stage.replaceChildren()
  return rows
}
