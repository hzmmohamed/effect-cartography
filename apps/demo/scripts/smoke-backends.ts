/**
 * Drive the Backends page in headless Chromium: every backend loads tiles and
 * says who made them (COGP also says which columns and level the style read); a theme switch refetches nothing; a simulated failure
 * falls back to the live server; a second load comes from the Cache API; the
 * TileJSON Schema is shown. Fails on page errors or failed tiles.
 *
 *   pnpm smoke   (runs scripts/smoke.ts, smoke-split.ts, then this)
 */
import { mkdirSync } from "node:fs"
import { chromium } from "playwright-core"
import { createServer } from "vite"

const executablePath = process.env.CHROMIUM ?? process.env.STAGEMAP_CHROMIUM
if (!executablePath) throw new Error("set CHROMIUM or enter the dev shell")
const server = await createServer({ root: new URL("..", import.meta.url).pathname, server: { port: 0 }, logLevel: "error" })
await server.listen()
const browser = await chromium.launch({ executablePath, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] })
const errors: Array<string> = []
const step = <A>(what: string, p: Promise<A>, ms = 30_000) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out: ${what}`)), ms))])
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  page.on("pageerror", (e) => errors.push(String(e)))
  page.on("console", (m) => m.type() === "error" && !m.location().url.endsWith("/favicon.ico") && errors.push(`${m.text()} ${m.location().url}`))
  await page.goto(`${server.resolvedUrls!.local[0]}#backends`)
  await page.waitForFunction(() => (window as any).__backends, null, { timeout: 20_000 })

  const idle = () =>
    step("idle", page.evaluate(() =>
      new Promise<void>((resolve) => {
        const m = (window as any).__backends.map
        if (m.loaded() && !m.isMoving() && m.areTilesLoaded()) setTimeout(resolve, 100)
        m.once("idle", () => setTimeout(resolve, 50))
      })))
  const tiles = () =>
    page.evaluate(() => {
      const ts = (window as any).__backends.tiles as Array<{ ok: boolean; servedBy?: string; cache?: string; fellBack: Array<string>; error?: string }>
      const ok = ts.filter((t) => t.ok)
      return {
        ok: ok.length,
        failed: ts.filter((t) => !t.ok && t.error !== "aborted").map((t) => t.error),
        servedBy: [...new Set(ok.map((t) => t.servedBy))],
        hits: ok.filter((t) => t.cache === "hit").length,
        fellBack: ok.filter((t) => t.fellBack.length).length
      }
    })
  const readout = async () => (await page.locator(".log").textContent())?.trim()
  const backend = page.locator(".controls select >> nth=0")
  const current = (p: string) =>
    page.waitForFunction((p) => (window as any).__backends?.config.primary === p, p, { timeout: 30_000 })
  const expectations: Record<string, string> = { pmtiles: "PMTiles", flatgeobuf: "FlatGeobuf", cogp: "COGP", xyz: "XYZ (TileJSON)", live: "live tile server" }

  for (const [p, name] of Object.entries(expectations)) {
    await backend.selectOption(p)
    await current(p)
    await idle()
    const r = await tiles()
    console.log(`load    : ${p.padEnd(10)} ${r.ok} tiles · made by ${r.servedBy.join(", ")} · ${await readout()}`)
    if (r.ok === 0) errors.push(`${p}: no tiles loaded`)
    if (r.failed.length) errors.push(`${p}: failed tiles: ${r.failed[0]}`)
    if (!r.servedBy.includes(name)) errors.push(`${p}: expected tiles made by ${name}, got ${r.servedBy.join(", ")}`)
    if (p === "cogp") {
      // the readout says what the style asked the file for
      const read = await page.locator(".readouts dd >> nth=7").textContent()
      console.log(`cogp    : ${read}`)
      if (!read?.includes("columns") || !read.includes("level")) errors.push(`cogp readout: ${read}`)
    }
  }

  // pre-styled archive: a theme switch changes the client style only
  await backend.selectOption("pmtiles")
  await current("pmtiles")
  await idle()
  await page.getByRole("button", { name: "Dark theme" }).click()
  await page.waitForTimeout(300)
  await idle()
  const theme = await tiles()
  console.log("theme   :", theme.ok, "tiles refetched ·", await readout())
  if (theme.ok !== 0) errors.push(`theme switch refetched ${theme.ok} tiles`)

  // the first backend fails: retried, then the live server answers
  await page.getByRole("button", { name: "Clear cache" }).click()
  await page.getByRole("button", { name: "Simulate failure of the first backend" }).click()
  await page.waitForTimeout(300)
  await idle()
  const down = await tiles()
  console.log("outage  :", down.ok, "tiles · made by", down.servedBy.join(", "), "·", down.fellBack, "fell back ·", await page.locator(".readouts dd >> nth=4").textContent())
  if (down.ok === 0 || down.servedBy.join() !== "live tile server" || down.fellBack !== down.ok) errors.push(`fallback: ${JSON.stringify(down)}`)
  await page.getByRole("button", { name: "Simulate failure of the first backend" }).click()
  await page.waitForTimeout(300)
  await idle()

  // the cache: clear, load (misses), load again (hits)
  await page.getByRole("button", { name: "Clear cache" }).click()
  await page.waitForTimeout(300)
  await idle()
  const cold = await tiles()
  await page.getByRole("button", { name: "Cache", exact: true }).click() // off
  await page.getByRole("button", { name: "Cache", exact: true }).click() // on again: a new map over the filled cache
  await page.waitForTimeout(300)
  await idle()
  const warm = await tiles()
  console.log("cache   : cold", cold.ok, "tiles,", cold.hits, "hits · warm", warm.ok, "tiles,", warm.hits, "hits ·", await page.locator(".readouts dd >> nth=5").textContent())
  if (warm.hits === 0 || warm.hits !== warm.ok) errors.push(`warm load: ${warm.hits} of ${warm.ok} tiles from the cache`)

  const schema = await page.locator(".files-body").nth(1).textContent()
  if (!schema?.includes("riders: Schema.Number")) errors.push(`no generated Schema shown: ${schema?.slice(0, 200)}`)
  else console.log("schema  : shown (riders: Schema.Number)")

  mkdirSync(new URL("../dist-shots/", import.meta.url), { recursive: true })
  await page.screenshot({ path: new URL("../dist-shots/smoke-backends.png", import.meta.url).pathname })
} finally {
  await browser.close()
  await server.close()
}
if (errors.length) {
  console.error(errors.join("\n"))
  process.exit(1)
}
console.log("smoke-backends ok")
