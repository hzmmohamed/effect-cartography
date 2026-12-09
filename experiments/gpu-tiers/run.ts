/**
 * Spike A, measured: the same layer and interactions through MapLibre's
 * pipeline and through the tier-compiled shader.
 *
 *   node gpu-tiers/run.ts [--n 50000,200000] [--modes maplibre,maplibre-diff,gpu] [--vis paint]
 *
 * Writes gpu-tiers/results.json. Software WebGL: thread times are real, frame
 * pacing and the GPU process's time are not what a real GPU would give.
 *
 * The shader is drawn without instancing here (four vertices a feature, as
 * MapLibre uploads them): SwiftShader runs an instanced draw one instance at a
 * time (417 ms a frame at 50k against 16.7 ms), which no hardware GPU does.
 */
import { writeFileSync } from "node:fs"
import { log, open, withTimeout } from "../lib/browser.ts"
import { quantiles } from "../lib/trace.ts"
import { threads, traced } from "../lib/traced.ts"

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? fallback : process.argv[i + 1]!
}
const counts = arg("n", "50000,200000").split(",").map(Number)
const modes = arg("modes", "maplibre,maplibre-diff,gpu").split(",")
const vis = arg("vis", "paint")

const session = await open()
const rows: Array<Record<string, unknown>> = []
const shots = new Map<string, string>()
let info: unknown
try {
  for (const n of counts) {
    for (const mode of modes) {
      const page = await session.browser.newPage({ viewport: { width: 1280, height: 860 } })
      page.on("pageerror", (e) => log("page error:", String(e)))
      page.on("console", (m) => m.type() === "error" && log("console error:", m.text()))
      await withTimeout("goto", 30_000, page.goto(`${session.url}gpu-tiers/index.html?n=${n}&mode=${mode}&vis=${vis}&instanced=0`))
      await withTimeout("start", 60_000, page.waitForFunction(() => (window as any).__spike !== undefined))
      await withTimeout("start", 60_000, page.evaluate(() => window.__spike.start))
      if (mode === "gpu") info = await page.evaluate(() => window.__spike.info())
      for (const scenario of ["load", "filter", "theme", "select", "pan"]) {
        const { result, summary } = await traced(session.browser, page, () =>
          withTimeout(`${mode} ${scenario}`, 120_000, page.evaluate((s) => window.__spike.run(s), scenario)) as Promise<Record<string, Array<number>>>)
        const m = quantiles(result.toIdleMs ?? result.gaps ?? [])
        const row = { stops: n, mode, scenario, measure: result.toIdleMs ? "to idle" : "frame gap", medianMs: m.median, maxMs: m.max, samples: m.n, ...threads(summary) }
        rows.push(row)
        log(JSON.stringify(row))
      }
      if (n === counts[0]) {
        await withTimeout("pose", 60_000, page.evaluate(() => window.__spike.run("pose")))
        shots.set(mode, (await page.locator("#map canvas").first().screenshot()).toString("base64"))
      }
      await page.close()
    }
  }

  // Do the two renderers draw the same picture?
  let visual: unknown = "not compared"
  if (shots.has("maplibre") && shots.has("gpu")) {
    const page = await session.browser.newPage()
    await page.goto(`${session.url}gpu-tiers/index.html?n=0&mode=gpu&instanced=0`)
    visual = await page.evaluate(async ([a, b]) => {
      const pixels = async (b64: string) => {
        const img = new Image()
        img.src = `data:image/png;base64,${b64}`
        await img.decode()
        const c = new OffscreenCanvas(img.width, img.height)
        const ctx = c.getContext("2d")!
        ctx.drawImage(img, 0, 0)
        return ctx.getImageData(0, 0, img.width, img.height)
      }
      const [x, y] = [await pixels(a!), await pixels(b!)]
      let differ = 0
      let far = 0
      let drawn = 0
      const bg = [x.data[0]!, x.data[1]!, x.data[2]!]
      for (let i = 0; i < x.data.length; i += 4) {
        const d = Math.max(Math.abs(x.data[i]! - y.data[i]!), Math.abs(x.data[i + 1]! - y.data[i + 1]!), Math.abs(x.data[i + 2]! - y.data[i + 2]!))
        if (x.data[i] !== bg[0] || x.data[i + 1] !== bg[1] || x.data[i + 2] !== bg[2]) drawn++
        if (d > 0) differ++
        if (d > 32) far++
      }
      const total = x.data.length / 4
      return { pixels: total, drawnInMaplibre: drawn, differAtAll: differ, differBy32of255: far, shareOfDrawnDifferingBy32: +(far / Math.max(1, drawn)).toFixed(4) }
    }, [shots.get("maplibre")!, shots.get("gpu")!])
    log("visual:", JSON.stringify(visual))
    await page.close()
  }
  for (const [mode, b64] of shots) writeFileSync(new URL(`./shot-${mode}.png`, import.meta.url), Buffer.from(b64, "base64"))
  writeFileSync(new URL("./results.json", import.meta.url), JSON.stringify({ renderer: "SwiftShader (software WebGL)", vis, compiledLayer: info, visual, rows }, null, 2))
} finally {
  await session.close()
}
