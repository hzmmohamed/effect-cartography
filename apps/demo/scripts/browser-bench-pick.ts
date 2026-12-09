/**
 * Run the Pick page's benchmark in headless Chromium (software WebGL) and save
 * it for the page: every implementation at 50k stops (z14.3, z12.6) and 500k
 * stops (z14.3). The server implementations are served by the Vite dev server
 * this script starts. Progress is printed as it happens; the run is capped at
 * 5 minutes, and every step inside it has its own timeout.
 *
 *   pnpm bench:pick      # writes src/generated/bench-pick.json
 */
import { writeFileSync } from "node:fs"
import { chromium } from "playwright-core"
import { createServer } from "vite"

const executablePath = process.env.CHROMIUM ?? process.env.STAGEMAP_CHROMIUM
if (!executablePath) throw new Error("set CHROMIUM or enter the dev shell (STAGEMAP_CHROMIUM)")
const stamp = () => new Date().toISOString().slice(11, 19)
const server = await createServer({ root: new URL("..", import.meta.url).pathname, server: { port: 0 }, logLevel: "error" })
await server.listen()
const browser = await chromium.launch({
  executablePath,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"]
})
const cap = setTimeout(() => {
  console.error(`${stamp()} giving up after 5 minutes`)
  process.exit(2)
}, 5 * 60_000)
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  const errors: Array<string> = []
  page.on("pageerror", (e) => errors.push(String(e)))
  page.on("console", (m) => {
    if (m.type() === "error" && !m.location().url.endsWith("/favicon.ico")) errors.push(m.text())
    if (m.text().startsWith("[pick-bench]")) console.log(stamp(), m.text())
  })
  console.log(stamp(), "starting")
  const quick = process.argv.includes("--quick") // one case; not written to src/generated
  await page.goto(`${server.resolvedUrls!.local[0]}?bench=pick${quick ? "&quick" : ""}#pick`)
  await page.waitForFunction(() => (window as any).__pickBench, null, { timeout: 5 * 60_000, polling: 1000 })
  const result = await page.evaluate(() => (window as any).__pickBench)
  if (result.error) throw new Error(`benchmark failed: ${result.error}`)
  if (!quick) writeFileSync(new URL("../src/generated/bench-pick.json", import.meta.url), JSON.stringify(result, null, 2))
  const pct = (a: any) => (a ? `${((100 * (a.differ + a.onlyMaplibre + a.onlyImpl)) / Math.max(1, a.hit)).toFixed(1)}% /${a.hit}` : "")
  console.table(result.rows.map((r: any) => ({
    n: r.stops, z: r.zoom, impl: r.impl,
    handler: r.handlerMedianMs.toFixed(2), mean: r.handlerMeanMs.toFixed(3), p95: r.handlerP95Ms.toFixed(2), max: r.handlerMaxMs.toFixed(1), reply: r.replyMedianMs.toFixed(2),
    latency: r.latencyMedianMs.toFixed(1), lp95: r.latencyP95Ms.toFixed(1), done: r.completed, sup: r.superseded, long: r.longTasks,
    mismatch: pct(r.agreement), filtered: pct(r.agreementFiltered), tiles: r.tiles, kB: (r.tileBytesMean / 1024).toFixed(1),
    make: r.tileMakeMedianMs.toFixed(0), error: r.error ?? ""
  })))
  for (const r of result.rows) {
    for (const a of [r.agreement, r.agreementFiltered]) if (a?.examples.length) console.log(r.impl, r.stops, r.zoom, `differ ${a.differ} onlyMaplibre ${a.onlyMaplibre} onlyImpl ${a.onlyImpl} nearEdge ${a.nearEdge};`, a.examples.join(" | "))
  }
  if (errors.length) console.error("page errors:\n" + errors.join("\n"))
} finally {
  clearTimeout(cap)
  await browser.close()
  await server.close()
}
