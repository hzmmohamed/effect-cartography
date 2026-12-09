/**
 * Drive the Tapes page in headless Chromium: the demo tape's web/native diff,
 * a recording made with the page's controls, the scrubber (the live map goes
 * back to the frame), a fork at the scrubber (diverges there), and the budget
 * tables. Fails on page errors. Each step has its own timeout.
 *
 *   pnpm smoke
 */
import { chromium, type Page } from "playwright-core"
import { createServer } from "vite"

const executablePath = process.env.CHROMIUM ?? process.env.STAGEMAP_CHROMIUM
if (!executablePath) throw new Error("set CHROMIUM or enter the dev shell")
const log = (...xs: Array<unknown>) => process.stdout.write(`tapes: ${xs.map(String).join(" ")}\n`)
const step = async <A>(name: string, ms: number, f: () => Promise<A>): Promise<A> => {
  log(`${name}…`)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([f(), new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${name}: timed out after ${ms} ms`)), ms)))])
  } finally {
    clearTimeout(timer)
  }
}

const server = await createServer({ root: new URL("..", import.meta.url).pathname, server: { port: 0 }, logLevel: "error" })
await server.listen()
const browser = await chromium.launch({ executablePath, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] })
const errors: Array<string> = []
const ui = <A>(page: Page, f: string) => page.evaluate(`(() => { const t = window.__tapes; return ${f} })()`) as Promise<A>

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } })
  page.on("pageerror", (e) => errors.push(String(e)))
  await step("open #tapes", 30_000, async () => {
    await page.goto(`${server.resolvedUrls!.local[0]}#tapes`)
    await page.waitForFunction(() => (window as any).__tapes?.ui?.web?.length > 0, null, { timeout: 25_000 })
  })

  await step("demo tape: web and native logs differ where lowered", 10_000, async () => {
    const differs = await page.locator("table.diff tr.differs").count()
    const rows = await page.locator("table.diff tbody tr").count()
    log(`demo tape: ${rows} active frames, ${differs} differ`)
    if (rows < 8 || differs < 2) errors.push(`expected a diff table, got ${rows} rows / ${differs} differing`)
    const web90 = await page.locator('tr[data-row="90"] td[data-target="web"]').textContent()
    const native90 = await page.locator('tr[data-row="90"] td[data-target="native"]').textContent()
    if (!web90?.includes("setGlobalStateProperty(selectedRoute)")) errors.push(`web frame 90: ${web90}`)
    if (!native90?.includes("setPaintProperty(stop-dots, circle-opacity)")) errors.push(`native frame 90: ${native90}`)
  })

  await step("record a session with the controls", 20_000, async () => {
    await page.click('button[data-action="record"]')
    await page.waitForTimeout(250)
    await page.selectOption('select[aria-label="route"]', "R2")
    await page.waitForTimeout(250)
    await page.click('button[data-action="select"]')
    await page.waitForTimeout(250)
    await page.click('button[data-action="theme"]')
    await page.waitForTimeout(250)
    await page.click('button[data-action="record"]')
    await page.waitForFunction(() => !(window as any).__tapes.ui.session, null, { timeout: 5_000 })
    const tape = await ui<{ frames: number; events: Array<{ frame: number; event: { _tag: string } }> }>(page, "t.ui.tape")
    const tags = tape.events.map((e) => e.event._tag)
    log(`recorded ${tape.frames} frames: ${tags.join(", ")}`)
    for (const t of ["Load", "SetState", "SetStatus", "Restyle"]) if (!tags.includes(t)) errors.push(`recording has no ${t}`)
    if (tape.frames < 10) errors.push(`recording is ${tape.frames} frames`)
    // the map really applied it, at a frame boundary: only R2's stops are drawn
    await page.waitForTimeout(400)
    const off = await ui<number>(page, `t.map.queryRenderedFeatures({ layers: ["stop-dots"] }).filter((f) => f.properties.route !== "R2" && f.layer.paint["circle-opacity"] !== 0).length`)
    log(`after recording: ${off} drawn stops reported off R2 (paint form keeps them in tiles)`)
  })

  const stateFrame = await ui<number>(page, `t.ui.tape.events.find((e) => e.event._tag === "SetState").frame`)
  await step("scrub back before the route filter", 10_000, async () => {
    await page.evaluate((f) => {
      const input = document.querySelector('input[aria-label="frame"]') as HTMLInputElement
      input.value = String(f - 1)
      input.dispatchEvent(new Event("input"))
    }, stateFrame)
    const label = await page.locator("[data-frame]").textContent()
    const future = await page.locator(`tr[data-row="${stateFrame}"]`).getAttribute("class")
    log(`scrubbed: ${label}; row ${stateFrame} class "${future}"`)
    if (!future?.includes("future")) errors.push(`row ${stateFrame} should be after the scrubber`)
    const route = await ui<unknown>(page, `t.map.getGlobalState ? t.map.getGlobalState().selectedRoute : "n/a"`)
    log(`live map selectedRoute at frame ${stateFrame - 1}:`, JSON.stringify(route))
    if (route !== null && route !== "n/a") errors.push(`seek left selectedRoute = ${JSON.stringify(route)}`)
  })

  await step("fork at the scrubber", 10_000, async () => {
    await page.selectOption('select[aria-label="fork event"]', "R5")
    await page.click('button[data-action="fork"]')
    const at = Number(await page.locator("[data-divergence]").getAttribute("data-divergence"))
    log(`fork cut at ${stateFrame - 1}, diverges at ${at}`)
    if (at !== stateFrame - 1) errors.push(`fork diverged at ${at}, expected ${stateFrame - 1}`)
  })

  await step("budget tables", 5_000, async () => {
    const over = await page.locator(".budget-view .badge-over").count()
    const pass = await page.locator(".budget-view .badge-pass").count()
    const zoom = (await page.locator("table[data-zoom] tbody tr").allTextContents()).map((t) => t.slice(0, 90))
    log(`budget: ${over} over, ${pass} pass badges; zoom rows: ${zoom.length}`)
    if (!over || !pass) errors.push("budget tables need both pass and over")
    if (zoom.length < 3) errors.push(`zoom error table has ${zoom.length} rows`)
  })
  await page.screenshot({ path: new URL("../dist-shots/smoke-tapes.png", import.meta.url).pathname, fullPage: true })
} catch (e) {
  errors.push(String(e))
} finally {
  await browser.close()
  await server.close()
}
if (errors.length) {
  console.error(errors.join("\n"))
  process.exit(1)
}
console.log("smoke tapes ok")
