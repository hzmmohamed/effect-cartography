/**
 * Drive the Compare page in headless Chromium: filter a route, switch theme,
 * change the visibleWhen strategy, click stops. Then the Validation page: inject
 * a bad record at several levels and check how each reports it. Fails on page
 * errors.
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
  await page.goto(`${server.resolvedUrls!.local[0]}#compare`)
  await page.waitForTimeout(3500)
  const logs = () => page.locator(".log").allTextContents()

  await page.selectOption(".controls select >> nth=0", "R3")
  await page.waitForTimeout(800)
  console.log("route  :", await logs())
  await page.getByRole("button", { name: "Dark theme" }).click()
  await page.waitForTimeout(800)
  console.log("theme  :", await logs())
  await page.selectOption(".controls select >> nth=2", "filter")
  await page.waitForTimeout(800)
  console.log("strat  :", await logs())
  await page.selectOption(".controls select >> nth=0", "")
  await page.waitForTimeout(800)

  for (const kind of ["raw", "staged"]) {
    const pane = `.pane-${kind}`
    const box = (await page.locator(`${pane} .map`).boundingBox())!
    // a stop MapLibre actually rendered, in screen pixels
    const pt = await page.evaluate((k) => {
      const map = (window as any).__maps[k]
      const f = map.queryRenderedFeatures({ layers: ["stop-dots"] })[0]
      const p = map.project(f.geometry.coordinates)
      return { x: p.x, y: p.y, name: f.properties.name }
    }, kind)
    await page.mouse.move(box.x + pt.x, box.y + pt.y)
    await page.mouse.click(box.x + pt.x, box.y + pt.y)
    await page.waitForTimeout(400)
    const picked = (await page.locator(`${pane} .pick`).textContent()) ?? ""
    console.log("pick   :", kind, "expected", pt.name, "→", picked)
    if (!picked.includes(pt.name)) errors.push(`${kind}: click did not pick ${pt.name}`)
  }
  await page.screenshot({ path: new URL("../dist-shots/smoke.png", import.meta.url).pathname })

  // ── Validation page ──
  await page.evaluate(() => (location.hash = "#validation"))
  await page.waitForFunction(() => /ms/.test(document.querySelector(".stat strong")?.textContent ?? ""), null, { timeout: 15_000 })
  const level = (v: string) => page.selectOption('select[aria-label="validation level"]', v)
  const inject = async (cls: "val-caught" | "val-slipped", label: string) => {
    const before = await page.locator(`.val-events li.${cls}`).count()
    await page.getByRole("button", { name: "Inject a bad record" }).click()
    try {
      await page.waitForFunction(([c, n]) => document.querySelectorAll(`.val-events li.${c}`).length > Number(n), [cls, before], { timeout: 3000 })
      console.log("valid. :", label, "→", (await page.locator(".val-events li").first().textContent())?.slice(0, 140))
    } catch {
      errors.push(`validation: ${label} did not log ${cls}; last: ${await page.locator(".val-events li").first().textContent()}`)
    }
  }
  await inject("val-caught", "Full")
  await level("trusted")
  await inject("val-slipped", "Trusted")
  await level("hash")
  await inject("val-slipped", "HashMatch, same build")
  await page.selectOption('select[aria-label="producer"]', "stale")
  await page.waitForTimeout(400)
  const verdict = (await page.locator(".val-verdict").textContent()) ?? ""
  console.log("valid. : stale producer →", verdict)
  if (!verdict.includes("fell back to Full")) errors.push(`validation: stale producer did not fall back (${verdict})`)
  await inject("val-caught", "HashMatch, older build")
  await page.selectOption('select[aria-label="vehicles"]', "10000")
  await level("sampled-1")
  await page.waitForTimeout(600)
  console.log("valid. : 10k, Sampled 1% →", await page.locator(".stats").textContent())
  await page.screenshot({ path: new URL("../dist-shots/smoke-validation.png", import.meta.url).pathname })
} finally {
  await browser.close()
  await server.close()
}
if (errors.length) {
  console.error(errors.join("\n"))
  process.exit(1)
}
console.log("smoke ok")
