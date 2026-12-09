/**
 * Drive the Targets page in headless Chromium: set a route and a stop status,
 * and check that each column logs the map calls its target needs (web:
 * global-state and feature-state; native: setPaintProperty and
 * setFeatureState; legacy: setFilter on overlay layers). Fails on page errors.
 *
 *   pnpm smoke
 */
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
  await page.goto(`${server.resolvedUrls!.local[0]}#targets`)
  await page.waitForFunction(() => (window as any).__targets?.map?.loaded(), null, { timeout: 15_000 })
  await page.waitForTimeout(500)

  const ops = (target: string) => page.locator(`ol.ops[data-target="${target}"] li`).allTextContents()
  const expect = async (step: string, target: string, needle: string) => {
    const got = await ops(target)
    console.log(`targets: ${step} · ${target} →`, got.length, "ops;", got[0]?.slice(0, 100))
    if (!got.some((o) => o.includes(needle))) errors.push(`${step}: ${target} has no "${needle}" in ${JSON.stringify(got)}`)
  }

  await page.selectOption('select[aria-label="selected route"]', "R2")
  await page.waitForTimeout(300)
  await expect("route", "web", "setGlobalStateProperty(selectedRoute)")
  await expect("route", "native", "setPaintProperty(stop-dots, circle-opacity)")
  await expect("route", "legacy", "setPaintProperty(stop-dots::Hovered, circle-opacity)")
  const webOps = await ops("web")
  if (webOps.length !== 1) errors.push(`route: web should make 1 call, made ${webOps.length}`)

  await page.getByRole("button", { name: "Hovered", exact: true }).click()
  await page.waitForTimeout(300)
  await expect("status", "web", "setFeatureState(stops/")
  await expect("status", "native", "setFeatureState(stops/")
  await expect("status", "legacy", "setFilter(stop-dots::Hovered)")

  await page.selectOption('select[aria-label="visibleWhen"]', "filter")
  await page.waitForTimeout(300)
  await page.selectOption('select[aria-label="selected route"]', "R3")
  await page.waitForTimeout(300)
  await expect("filter form", "native", "setFilter(stop-dots)")
  // the web map really applied it: no visible stop is off route R3
  const offRoute = await page.evaluate(() => {
    const map = (window as any).__targets.map
    return map.queryRenderedFeatures({ layers: ["stop-dots"] }).filter((f: any) => f.properties.route !== "R3").length
  })
  console.log("targets: web map, stops drawn off R3 →", offRoute)
  if (offRoute !== 0) errors.push(`web map still draws ${offRoute} stops off R3`)
  const report = (await page.locator("table").first().textContent()) ?? ""
  if (!report.includes("global-state") || !report.includes("feature-state")) errors.push("lowering report is missing rows")
  await page.screenshot({ path: new URL("../dist-shots/smoke-targets.png", import.meta.url).pathname, fullPage: true })
} finally {
  await browser.close()
  await server.close()
}
if (errors.length) {
  console.error(errors.join("\n"))
  process.exit(1)
}
console.log("smoke targets ok")
