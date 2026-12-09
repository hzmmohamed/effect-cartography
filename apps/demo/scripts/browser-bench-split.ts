/**
 * Run the Split page's benchmark in headless Chromium (software WebGL) and save
 * it for the page: every placement and tier, 10k and 50k stops, z12 and z14.
 * The HTTP placement is served by the Vite dev server this script starts.
 *
 *   pnpm bench:split      # writes src/generated/bench-split.json
 */
import { writeFileSync } from "node:fs"
import { chromium } from "playwright-core"
import { createServer } from "vite"

const executablePath = process.env.CHROMIUM ?? process.env.STAGEMAP_CHROMIUM
if (!executablePath) throw new Error("set CHROMIUM or enter the dev shell (STAGEMAP_CHROMIUM)")
const server = await createServer({ root: new URL("..", import.meta.url).pathname, server: { port: 0 }, logLevel: "error" })
await server.listen()
const browser = await chromium.launch({
  executablePath,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"]
})
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  const errors: Array<string> = []
  page.on("pageerror", (e) => errors.push(String(e)))
  page.on("console", (m) => {
    if (m.type() === "error" && !m.location().url.endsWith("/favicon.ico")) errors.push(m.text())
  })
  let last = ""
  const progress = setInterval(async () => {
    const s = await page.locator(".page:not([hidden]) .muted >> text=/^Running/").first().textContent().catch(() => null)
    if (s && s !== last) console.log((last = s))
  }, 2000)
  await page.goto(`${server.resolvedUrls!.local[0]}?bench=split#split`)
  await page.waitForFunction(() => (window as any).__splitBench, null, { timeout: 30 * 60_000, polling: 1000 })
  clearInterval(progress)
  const result = await page.evaluate(() => (window as any).__splitBench)
  writeFileSync(new URL("../src/generated/bench-split.json", import.meta.url), JSON.stringify(result, null, 2))
  console.table(result.rows.map((r: any) => ({
    n: r.stops, z: r.zoom, placement: r.placement, tier: r.tier,
    load: r.loadMs.toFixed(0), jump: r.panMedianMs.toFixed(0), p90: r.panP90Ms.toFixed(0),
    tileMs: r.tileMedianMs.toFixed(1), kB: (r.bytesPerTile / 1024).toFixed(1), client: r.clientMedianMs.toFixed(1),
    theme: r.themeMs.toFixed(0), refetch: r.themeRefetches, tiles: r.tiles, aborted: r.aborted
  })))
  if (errors.length) console.error("page errors:\n" + errors.join("\n"))
} finally {
  await browser.close()
  await server.close()
}
