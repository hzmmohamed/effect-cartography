/**
 * The slot shader against `gpu-tiers`' compiled shader in headless Chromium
 * (SwiftShader: software WebGL, so frame times compare the two shaders, not a
 * real GPU). Checks drawn pixels before any timing is trusted.
 *
 *   node slots/gpu-run.ts [--n 50000] [--zoom 13]
 *
 * Writes slots/results-gpu.json and slots/shot-gpu.png.
 */
import { writeFileSync } from "node:fs"
import { log, open, withTimeout } from "../lib/browser.ts"

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? fallback : process.argv[i + 1]!
}
const n = Number(arg("n", "50000"))
const zoom = Number(arg("zoom", "13"))
const started = performance.now()
const say = (...xs: Array<unknown>) => log(`${((performance.now() - started) / 1000).toFixed(1)}s`, ...xs)

const cap = setTimeout(() => {
  say("past the 5 minute cap: exiting")
  process.exit(2)
}, 5 * 60_000)
const session = await withTimeout("open", 60_000, open())
try {
  const page = await session.browser.newPage({ viewport: { width: 1024, height: 768 } })
  page.on("pageerror", (e) => say("page error:", String(e)))
  page.on("console", (m) => m.type() === "error" && say("console error:", m.text()))
  say("goto")
  await withTimeout("goto", 60_000, page.goto(`${session.url}slots/gpu/index.html?n=${n}&zoom=${zoom}`))
  await withTimeout("page ready", 120_000, page.waitForFunction(() => (window as any).__slots !== undefined, undefined, { timeout: 120_000 }))
  const info = await withTimeout("info", 30_000, page.evaluate(() => window.__slots.info()))
  say(JSON.stringify(info))

  const poses = await page.evaluate(() => {
    const { ids, routes } = window.__slots
    return [
      { theme: "light", route: null, selected: [], hovered: [] },
      { theme: "dark", route: null, selected: [], hovered: [] },
      { theme: "light", route: routes[2], selected: [], hovered: [] },
      { theme: "dark", route: routes[5], selected: ids.slice(0, 400).filter((_, i) => i % 3 === 0), hovered: ids.slice(0, 400).filter((_, i) => i % 3 === 1) },
      { theme: "light", route: null, selected: ids.filter((_, i) => i % 50 === 0), hovered: ids.filter((_, i) => i % 50 === 25) }
    ]
  })
  const visual = []
  for (const pose of poses) {
    const r = await withTimeout("compare", 60_000, page.evaluate((p) => window.__slots.compare(p as any), pose))
    say("compare", JSON.stringify(r))
    if (r.drawnBase === 0 || r.drawnSlots === 0) throw new Error("a renderer drew nothing: timings would be void")
    visual.push(r)
  }
  await page.evaluate((p) => window.__slots.compare(p as any), poses[3])
  writeFileSync(new URL("./shot-gpu.png", import.meta.url), await page.locator("#c").screenshot())

  const timing: Record<string, unknown> = {}
  for (const which of ["base", "slots"] as const) {
    const frameMs = await withTimeout(`${which} frames`, 120_000, page.evaluate((w) => window.__slots.frames(w, 15), which))
    const theme = await withTimeout(`${which} theme`, 120_000, page.evaluate((w) => window.__slots.update(w, "theme", 10), which))
    const route = await withTimeout(`${which} route`, 120_000, page.evaluate((w) => window.__slots.update(w, "route", 10), which))
    const status = await withTimeout(`${which} status`, 120_000, page.evaluate((w) => window.__slots.update(w, "status", 10), which))
    timing[which] = { frameMs, theme, route, status }
    say(which, JSON.stringify(timing[which]))
  }
  writeFileSync(new URL("./results-gpu.json", import.meta.url), JSON.stringify({ renderer: "SwiftShader (software WebGL), non-instanced: four vertices a feature", info, visual, timing }, null, 2) + "\n")
  say("wrote slots/results-gpu.json")
} finally {
  clearTimeout(cap)
  await session.close()
}
