/**
 * Run the interaction benchmark in headless Chromium (software WebGL) and save
 * it for the Benchmarks page. Needs a Chromium binary: the dev shell sets
 * STAGEMAP_CHROMIUM; otherwise pass CHROMIUM=/path/to/chrome.
 *
 *   pnpm bench:browser            # writes src/generated/bench-browser.json
 *   pnpm bench:browser --shots    # also screenshots each page into dist-shots/
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { chromium } from "playwright-core"
import { createServer } from "vite"

const executablePath = process.env.CHROMIUM ?? process.env.STAGEMAP_CHROMIUM
if (!executablePath) throw new Error("set CHROMIUM or enter the dev shell (STAGEMAP_CHROMIUM)")
const shots = process.argv.includes("--shots")
const root = new URL("..", import.meta.url).pathname

const server = await createServer({ root, server: { port: 0 }, logLevel: "error" })
await server.listen()
const url = server.resolvedUrls!.local[0]!
const browser = await chromium.launch({
  executablePath,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"]
})

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  const errors: Array<string> = []
  page.on("pageerror", (e) => errors.push(String(e)))
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()))

  if (shots) {
    mkdirSync(new URL("../dist-shots/", import.meta.url), { recursive: true })
    for (const tab of ["compare", "compose", "types", "bench"]) {
      await page.goto(`${url}#${tab}`)
      await page.waitForTimeout(tab === "compare" || tab === "compose" ? 4000 : 800)
      await page.screenshot({ path: new URL(`../dist-shots/${tab}.png`, import.meta.url).pathname, fullPage: true })
      console.log(`shot ${tab}`)
    }
  } else {
    await page.goto(`${url}?bench=auto#bench`)
    await page.waitForFunction(() => (window as any).__benchResult, null, { timeout: 15 * 60_000, polling: 1000 })
    const result = await page.evaluate(() => (window as any).__benchResult)
    writeFileSync(new URL("../src/generated/bench-browser.json", import.meta.url), JSON.stringify(result, null, 2))
    console.table(result.rows.map((r: any) => ({ stops: r.stops, interaction: r.interaction, approach: r.approach, median: r.medianMs.toFixed(1), p90: r.p90Ms.toFixed(1) })))
  }
  if (errors.length) console.error("page errors:\n" + errors.join("\n"))
} finally {
  await browser.close()
  await server.close()
}
