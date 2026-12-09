/**
 * Spike D, measured: frame pacing of the shader renderer on the main thread and
 * in a worker (OffscreenCanvas), with an idle page and with the main thread
 * blocked 120 ms out of every 200.
 *
 *   node offscreen/run.ts [--n 50000]
 *
 * Writes offscreen/results.json. Software WebGL: the frame floor is whatever
 * SwiftShader manages, so read the rows against each other.
 */
import { writeFileSync } from "node:fs"
import { log, open, withTimeout } from "../lib/browser.ts"
import { quantiles } from "../lib/trace.ts"

const i = process.argv.indexOf("--n")
const n = i < 0 ? 50_000 : Number(process.argv[i + 1])

const session = await open()
const rows: Array<Record<string, unknown>> = []
try {
  for (const where of ["main", "worker"]) {
    for (const jank of [0, 120]) {
      const page = await session.browser.newPage({ viewport: { width: 1280, height: 860 } })
      page.on("pageerror", (e) => log("page error:", String(e)))
      await withTimeout("goto", 30_000, page.goto(`${session.url}offscreen/index.html?n=${n}&where=${where}&jank=${jank}`))
      await withTimeout("start", 30_000, page.waitForFunction(() => (window as any).__offscreen !== undefined))
      const r = await withTimeout(`${where} jank=${jank}`, 60_000, page.evaluate(() => window.__offscreen))
      const g = quantiles(r.gaps)
      const row = {
        stops: n, renderer: where, mainBlockedMsPer200: jank,
        frames: g.n, gapMedianMs: g.median, gapP95Ms: g.p95, gapMaxMs: g.max,
        framesOver50ms: r.gaps.filter((x) => x > 50).length,
        ...(r.transferMs === undefined ? {} : { handOverMs: +r.transferMs.toFixed(2) })
      }
      rows.push(row)
      log(JSON.stringify(row))
      await page.close()
    }
  }
  writeFileSync(new URL("./results.json", import.meta.url), JSON.stringify({ renderer: "SwiftShader (software WebGL)", rows }, null, 2))
} finally {
  await session.close()
}
