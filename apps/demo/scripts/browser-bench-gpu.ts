/**
 * The GPU tab's benchmark in headless Chromium, through the same remote runner
 * page a real GPU runs (gpu-remote.html), so this also checks the runner.
 *
 *   pnpm bench:gpu            # 50k and 200k stops: maplibre, gpu, gpu-baseline (load only) → src/generated/bench-gpu.json
 *   pnpm bench:gpu --quick    # 5k stops, every mode including instanced; not written
 *
 * SwiftShader caveats: software WebGL, so frame pacing and GPU time are not
 * what hardware gives; JavaScript time on the main thread and in MapLibre's
 * workers is real. Instanced draws are pathologically slow in SwiftShader
 * (one instance at a time), so the full run leaves `gpu-instanced` out.
 * Times are to `idle` at z12 with `fadeDuration: 0`: the labels stay in
 * MapLibre and read the route filter, and their 300 ms fade would otherwise
 * be in every filter time on both targets. Capped at 5 minutes; each step has its own
 * timeout; progress prints as it happens.
 */
import { writeFileSync } from "node:fs"
import { chromium } from "playwright-core"
import { serve } from "./serve-gpu-remote.ts"

const executablePath = process.env.CHROMIUM ?? process.env.STAGEMAP_CHROMIUM
if (!executablePath) throw new Error("set CHROMIUM or enter the dev shell (STAGEMAP_CHROMIUM)")
const stamp = () => new Date().toISOString().slice(11, 19)
const quick = process.argv.includes("--quick")

let deliver: (data: any) => void = () => {}
const results = new Promise<any>((resolve) => (deliver = resolve))
const server = await serve({ port: 0, onResults: (data) => deliver(data) })
const browser = await chromium.launch({ executablePath, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] })
const cap = setTimeout(() => {
  console.error(`${stamp()} giving up after 5 minutes`)
  process.exit(2)
}, 5 * 60_000)
try {
  const page = await browser.newPage({ viewport: { width: 1300, height: 1100 } })
  const errors: Array<string> = []
  page.on("pageerror", (e) => errors.push(String(e)))
  page.on("console", (m) => {
    if (m.text().startsWith("[gpu-remote]")) console.log(stamp(), m.text().slice(13))
    else if (m.type() === "error" && !m.location().url.endsWith("/favicon.ico")) errors.push(m.text())
  })
  const query = quick ? "quick&auto" : "counts=50000,200000&modes=maplibre,gpu,gpu-baseline&auto"
  await page.goto(`${server.resolvedUrls!.local[0]}gpu-remote.html?${query}`)
  const data = await Promise.race([
    results,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no results within 4.5 minutes")), 270_000))
  ])
  console.table(data.rows.map((r: any) => ({
    stops: r.stops, mode: r.mode, scenario: r.scenario, median: r.medianMs?.toFixed(1), max: r.maxMs?.toFixed(1), n: r.samples,
    long: r.longTasks, longest: r.longestTaskMs?.toFixed(0), drawn: r.drawnAfter ?? r.drawnPixels ?? "", error: r.error ?? ""
  })))
  const loads = data.rows.filter((r: any) => r.breakdown)
  if (loads.length) {
    console.log("load, part by part (ms of main thread unless noted):")
    console.table(loads.map((r: any) => ({
      stops: r.stops, mode: r.mode, toIdle: r.medianMs?.toFixed(0), longest: r.longestTaskMs?.toFixed(0),
      columns: r.breakdown.columnsMs.toFixed(1), worker: r.breakdown.workerMs.toFixed(1), upload: r.breakdown.uploadMs.toFixed(1),
      handoff: r.breakdown.handoffMs === undefined ? `waiting: ${r.breakdown.waiting.join(",")}` : r.breakdown.handoffMs.toFixed(1)
    })))
  }
  console.log("drawn pixels:", JSON.stringify(data.drawnPixels))
  console.log("uploads:", JSON.stringify(Object.fromEntries(Object.entries(data.layers).map(([k, v]: [string, any]) => [k, v?.uploads]))))
  if (!quick) {
    writeFileSync(new URL("../src/generated/bench-gpu.json", import.meta.url), JSON.stringify({ ...data, renderer: `${data.renderer} (headless)` }, null, 2))
  }
  const blank = Object.entries(data.drawnPixels).filter(([, v]) => v === 0)
  if (blank.length) errors.push(`drew nothing: ${blank.map(([k]) => k).join(", ")}`)
  if (errors.length) {
    console.error("page errors:\n" + errors.join("\n"))
    process.exitCode = 1
  }
} finally {
  clearTimeout(cap)
  await browser.close()
  await server.close()
}
// Something Vite leaves behind keeps Node alive for minutes after close(): end here.
process.exit(process.exitCode ?? 0)
