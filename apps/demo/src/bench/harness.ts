/**
 * Browser benchmark: drive both versions through the same interactions and
 * time each one until MapLibre reports `idle` (tiles rebuilt, frame drawn).
 * Used by the Benchmarks page and by scripts/browser-bench.ts.
 */
import type { Map } from "maplibre-gl"
import { center, generate, routeIds } from "../data.ts"
import type { Controller } from "../examples/controller.ts"
import { createRaw } from "../examples/raw/controller.ts"
import { createStaged } from "../examples/staged/controller.ts"

export type Approach = "raw" | "staged" | "staged-filter"

export interface Row {
  readonly approach: Approach
  readonly stops: number
  readonly interaction: string
  readonly medianMs: number
  readonly p90Ms: number
  readonly samples: number
}

export interface Config {
  readonly stopCounts: ReadonlyArray<number>
  readonly rounds: number
  readonly stage: HTMLElement
  readonly onProgress?: (msg: string) => void
}

const idle = (map: Map) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timed out waiting for idle")), 20_000)
    map.once("idle", () => {
      clearTimeout(t)
      resolve()
    })
  })

const timed = async (map: Map, act: () => void) => {
  const done = idle(map)
  const t0 = performance.now()
  act()
  map.triggerRepaint()
  await done
  return performance.now() - t0
}

const stats = (xs: Array<number>) => {
  const s = [...xs].sort((a, b) => a - b)
  return { medianMs: s[Math.floor(s.length / 2)]!, p90Ms: s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]! }
}

type Init = Parameters<typeof createRaw>[1]
const makers: Record<Approach, (el: HTMLElement, init: Init) => Controller> = {
  raw: createRaw,
  staged: (el, init) => createStaged(el, init, "paint"),
  "staged-filter": (el, init) => createStaged(el, init, "filter")
}

export const run = async (config: Config): Promise<Array<Row>> => {
  const rows: Array<Row> = []
  for (const n of config.stopCounts) {
    const net = generate(n)
    const ids = net.stops.map((s) => s.properties.id)
    for (const approach of ["raw", "staged", "staged-filter"] as const) {
      config.onProgress?.(`${approach} · ${n.toLocaleString()} stops`)
      const el = document.createElement("div")
      el.style.cssText = "width:800px;height:500px"
      config.stage.replaceChildren(el)
      // fadeDuration 0: idle isn't held by the 300 ms label fade, but labels are re-placed every frame (docs/ideas.md)
      const c: Controller = makers[approach](el, { center: [center[0], center[1]], zoom: 12, fadeDuration: 0 })
      await new Promise((r) => c.map.once("load", r))
      await idle(c.map).catch(() => {})

      const record = (interaction: string, samples: Array<number>) =>
        rows.push({ approach, stops: n, interaction, samples: samples.length, ...stats(samples) })

      record("Load data", [await timed(c.map, () => c.setData(net))])

      const sample = async (fn: (i: number) => void) => {
        const out: Array<number> = []
        for (let i = 0; i < config.rounds; i++) out.push(await timed(c.map, () => fn(i)))
        return out
      }
      record("Filter to one route", await sample((i) => c.selectRoute(i % 2 ? null : routeIds[i % routeIds.length]!)))
      record("Select a stop", await sample((i) => c.selectStop(ids[(i * 7919) % ids.length]!)))
      record("Hover a stop", await sample((i) => c.hoverStop(ids[(i * 104729) % ids.length]!)))
      record("Switch theme", await sample((i) => c.setTheme(i % 2 ? "light" : "dark")))
      c.map.remove()
    }
  }
  config.stage.replaceChildren()
  return rows
}
