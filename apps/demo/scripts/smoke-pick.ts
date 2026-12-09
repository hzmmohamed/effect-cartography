/**
 * Drive the Pick page in headless Chromium: for every implementation, hover a
 * stop and check the highlight (feature-state through Runtime.setStatus); then
 * filter its route away and check the stop is no longer picked. Fails on page
 * errors. Every wait has its own timeout.
 *
 *   pnpm smoke   (runs scripts/smoke.ts, smoke-split.ts, then this)
 */
import { chromium } from "playwright-core"
import { createServer } from "vite"

const executablePath = process.env.CHROMIUM ?? process.env.STAGEMAP_CHROMIUM
if (!executablePath) throw new Error("set CHROMIUM or enter the dev shell")
const server = await createServer({ root: new URL("..", import.meta.url).pathname, server: { port: 0 }, logLevel: "error" })
await server.listen()
const browser = await chromium.launch({ executablePath, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] })
const errors: Array<string> = []
const log = (...xs: Array<unknown>) => console.log(new Date().toISOString().slice(11, 19), ...xs)
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  page.setDefaultTimeout(30_000)
  page.on("pageerror", (e) => errors.push(String(e)))
  page.on("console", (m) => m.type() === "error" && !m.location().url.endsWith("/favicon.ico") && errors.push(`${m.text()} ${m.location().url}`))
  await page.goto(`${server.resolvedUrls!.local[0]}#pick`)

  const impl = page.locator(".controls select >> nth=0")
  const route = page.locator(".controls select >> nth=2")
  for (const name of ["maplibre", "tiles-local", "tiles-http", "server"]) {
    await route.selectOption("")
    await impl.selectOption(name)
    await page.waitForFunction((n) => (window as any).__pick?.impl === n && (window as any).__pick.map.loaded(), name, { timeout: 30_000 })
    await page.evaluate(() =>
      new Promise<void>((resolve) => {
        const m = (window as any).__pick.map
        if (!m.isMoving() && m.areTilesLoaded()) setTimeout(resolve, 100)
        m.once("idle", () => resolve())
      }))
    // a stop MapLibre drew, and where it is
    const target = await page.evaluate(() => {
      const map = (window as any).__pick.map
      const f = map.queryRenderedFeatures({ layers: ["stop-dots"] })[0]
      if (!f) return undefined
      const p = map.project(f.geometry.coordinates)
      return { x: p.x, y: p.y, id: f.id, route: f.properties.route }
    })
    if (!target) {
      errors.push(`${name}: no stop rendered`)
      continue
    }
    const box = (await page.locator(".split-layout .map").boundingBox())!
    // move in, then onto the stop, so a hover change happens
    await page.mouse.move(box.x + 5, box.y + 5)
    await page.mouse.move(box.x + target.x, box.y + target.y)
    const hovered = await page.waitForFunction(() => {
      const p = (window as any).__pick
      const c = p.hover.current
      return c._tag === "Some" ? { id: c.value.id, layer: c.value.layer } : undefined
    }, null, { timeout: 10_000 }).then((h) => h.jsonValue()).catch(() => undefined)
    const state = hovered && await page.evaluate((h) =>
      (window as any).__pick.map.getFeatureState({ source: "stops", sourceLayer: h.layer === "cluster-dots" ? "stop-clusters" : "stops", id: h.id }), hovered)
    log(`${name.padEnd(11)} hovered ${JSON.stringify(hovered)} state ${JSON.stringify(state)} · ${await page.locator(".readouts").innerText().then((t) => t.split("\n").slice(0, 6).join(" | "))}`)
    if (!hovered) errors.push(`${name}: nothing hovered at a rendered stop`)
    else if (state?.status !== "Hovered") errors.push(`${name}: highlight not set on ${hovered.id}`)

    // hide the stop's route: it must no longer be picked
    const other = target.route === "R1" ? "R2" : "R1"
    await route.selectOption(other)
    await page.mouse.move(box.x + target.x + 1, box.y + target.y)
    await page.mouse.move(box.x + target.x, box.y + target.y)
    await page.waitForTimeout(500)
    const after = await page.evaluate(() => {
      const c = (window as any).__pick.hover.current
      return c._tag === "Some" ? { id: c.value.id, route: c.value.properties.route } : undefined
    })
    log(`${name.padEnd(11)} route ${other} only → ${JSON.stringify(after)}`)
    if (after && after.id === target.id) errors.push(`${name}: picked ${target.id} although its route is filtered out`)
  }
} finally {
  await browser.close()
  await server.close()
}
if (errors.length) {
  console.error(errors.join("\n"))
  process.exit(1)
}
console.log("smoke-pick ok")
