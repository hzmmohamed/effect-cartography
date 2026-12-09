/**
 * Drive the Split page in headless Chromium: every placement and tier loads
 * tiles, a theme switch refetches none, the route filter and hover work.
 * Fails on page errors or failed tiles.
 *
 *   pnpm smoke   (runs scripts/smoke.ts, then this)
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
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  page.on("pageerror", (e) => errors.push(String(e)))
  page.on("console", (m) => m.type() === "error" && !m.location().url.endsWith("/favicon.ico") && errors.push(`${m.text()} ${m.location().url}`))
  await page.goto(`${server.resolvedUrls!.local[0]}#split`)
  await page.waitForFunction(() => (window as any).__split, null, { timeout: 20_000 })

  const idle = () =>
    page.evaluate(() =>
      new Promise<void>((resolve) => {
        const m = (window as any).__split.map
        if (m.loaded() && !m.isMoving() && m.areTilesLoaded()) setTimeout(resolve, 50)
        m.once("idle", () => resolve())
      }))
  const tiles = () =>
    page.evaluate(() => {
      const ts = (window as any).__split.tiles as Array<{ outcome: string; bytes: number; error?: string }>
      return { ok: ts.filter((t) => t.outcome === "ok").length, failed: ts.filter((t) => t.outcome === "failed").map((t) => t.error) }
    })
  /** Wait until the page has rebuilt its map for this placement and tier. */
  const current = (p: string, t: string) =>
    page.waitForFunction(([p, t]) => {
      const s = (window as any).__split
      return s && s.config.placement === p && s.config.tier === t
    }, [p, t], { timeout: 30_000 })
  const placement = page.locator(".controls select >> nth=0")
  const tier = page.locator(".controls select >> nth=1")

  for (const p of ["main", "worker", "http"]) {
    for (const t of ["raw", "derived", "prestyled"]) {
      await placement.selectOption(p)
      await tier.selectOption(t)
      await current(p, t)
      await idle()
      const r = await tiles()
      console.log(`load   : ${p.padEnd(6)} ${t.padEnd(9)} ${r.ok} tiles · ${await page.locator(".log").textContent()}`)
      if (r.ok === 0) errors.push(`${p}/${t}: no tiles loaded`)
      if (r.failed.length) errors.push(`${p}/${t}: failed tiles: ${r.failed[0]}`)
    }
  }

  // theme switch: the client style changes, the tiles don't
  await page.getByRole("button", { name: "Dark theme" }).click()
  await page.waitForTimeout(300)
  await idle()
  const afterTheme = await tiles()
  console.log("theme  :", afterTheme.ok, "tiles refetched ·", await page.locator(".log").textContent())
  if (afterTheme.ok !== 0) errors.push(`theme switch refetched ${afterTheme.ok} tiles`)

  await page.locator(".controls select >> nth=3").selectOption("R3")
  await page.waitForTimeout(300)
  console.log("route  :", await page.locator(".log").textContent())

  // single stops at z14: hover one and check its feature-state
  await page.evaluate(() => (window as any).__split.map.jumpTo({ zoom: 14.2 }))
  await idle()
  const pt = await page.evaluate(() => {
    const map = (window as any).__split.map
    const f = map.queryRenderedFeatures({ layers: ["stop-dots"] }).find((f: any) => f.properties.route === "R3")
    if (!f) return undefined
    const p = map.project(f.geometry.coordinates)
    return { x: p.x, y: p.y, id: f.id }
  })
  if (!pt) errors.push("no stop rendered at z14 for R3")
  else {
    const box = (await page.locator(".split-layout .map").boundingBox())!
    await page.mouse.move(box.x + pt.x, box.y + pt.y)
    await page.waitForTimeout(300)
    const st = await page.evaluate((id) =>
      (window as any).__split.map.getFeatureState({ source: "stops", sourceLayer: "stops", id }), pt.id)
    console.log("hover  :", pt.id, st)
    if (st?.status !== "Hovered") errors.push(`hover did not set feature-state on ${pt.id}`)
  }

  await placement.selectOption("geojson")
  await current("geojson", "prestyled")
  await idle()
  console.log("geojson:", await page.locator(".log").textContent())

  mkdirSync(new URL("../dist-shots/", import.meta.url), { recursive: true })
  await page.screenshot({ path: new URL("../dist-shots/smoke-split.png", import.meta.url).pathname })
} finally {
  await browser.close()
  await server.close()
}
if (errors.length) {
  console.error(errors.join("\n"))
  process.exit(1)
}
console.log("smoke-split ok")
