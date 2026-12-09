/**
 * Spike C, measured: what does the main thread spend on labels while panning
 * and zooming, with MapLibre colliding them and with the placement precomputed?
 *
 *   STAGEMAP_MAPLIBRE_DEV=1 node labels/run.ts [--n 50000] [--fade 300,0]
 *
 * Needs MapLibre's unminified build for the phase names. Writes labels/results.json.
 */
import { writeFileSync } from "node:fs"
import { log, open, withTimeout } from "../lib/browser.ts"
import { quantiles } from "../lib/trace.ts"
import { threads, traced } from "../lib/traced.ts"
import { categories } from "../profile/categories.ts"

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? fallback : process.argv[i + 1]!
}
const n = Number(arg("n", "50000"))
const fades = arg("fade", "300,0").split(",").map(Number)
const dev = process.env.STAGEMAP_MAPLIBRE_DEV === "1"
if (!dev) log("note: without STAGEMAP_MAPLIBRE_DEV=1 the label phases can't be named; only totals are meaningful")

const session = await open()
const rows: Array<Record<string, unknown>> = []
const extra: Record<string, unknown> = {}
try {
  for (const fade of fades) {
    for (const mode of ["collide", "precomputed"]) {
      const page = await session.browser.newPage({ viewport: { width: 1280, height: 860 } })
      page.on("pageerror", (e) => log("page error:", String(e)))
      await withTimeout("goto", 30_000, page.goto(`${session.url}labels/index.html?n=${n}&mode=${mode}&fade=${fade}${dev ? "&dev=1" : ""}`))
      await withTimeout("ready", 90_000, page.waitForFunction(() => (window as any).__labels !== undefined))
      await withTimeout("ready", 90_000, page.evaluate(() => window.__labels.ready))
      if (mode === "precomputed" && !("precompute" in extra)) {
        extra.precompute = await page.evaluate(() => ({ ms: +window.__labels.precomputeMs.toFixed(1), stopsByFirstLabelZoom: window.__labels.placedByZoom }))
        log("precompute:", JSON.stringify(extra.precompute))
      }
      for (const scenario of ["pan", "zoom"]) {
        const { result, summary } = await traced(session.browser, page, () =>
          withTimeout(`${mode} ${scenario}`, 120_000, page.evaluate((s) => window.__labels.run(s), scenario)) as Promise<{ gaps: Array<number>; renderMs: Array<number> }>, categories)
        const main = summary.threads.find((t) => t.thread === "CrRendererMain")
        const labelMs = [...(main?.category ?? [])].filter(([k]) => k.startsWith("labels:")).reduce((a, [, v]) => a + v, 0)
        const render = quantiles(result.renderMs)
        const row = {
          stops: n, fadeMs: fade, mode, scenario,
          renderJsMedianMs: render.median, renderJsP95Ms: render.p95, renderJsMaxMs: render.max, renderJsSumMs: render.sum,
          mainLabelMs: +labelMs.toFixed(0), mainSampledMs: +(main?.activeMs ?? 0).toFixed(0),
          ...threads(summary)
        }
        rows.push(row)
        log(JSON.stringify(row))
      }
      if (fade === fades[0]) {
        const census = await withTimeout("census", 120_000, page.evaluate(() => window.__labels.run("census")))
        extra[`census-${mode}`] = census
        log(`census ${mode}:`, JSON.stringify(census))
        await page.locator("#map canvas").first().screenshot({ path: new URL(`./shot-${mode}.png`, import.meta.url).pathname })
      }
      await page.close()
    }
  }
  writeFileSync(new URL("./results.json", import.meta.url), JSON.stringify({ renderer: "SwiftShader (software WebGL)", maplibre: dev ? "dev build" : "production build", ...extra, rows }, null, 2))
} finally {
  await session.close()
}
