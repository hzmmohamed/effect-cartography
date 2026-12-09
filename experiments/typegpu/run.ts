/**
 * Headless check of the TypeGPU spike (software rendering, so correctness, not speed):
 *
 *   node typegpu/run.ts [--n 5000] [--modes tgl,webgpu] [--out results.json]
 *
 * For each mode: does it start, does it draw pixels, how long do the scenarios
 * take, does the compute pass agree with `Evaluate`, and does the picture match
 * MapLibre's and the hand-written GLSL spike's. Writes typegpu/results.json and
 * typegpu/shot-*.png.
 *
 * Chromium gets a WebGPU adapter here with `--enable-unsafe-webgpu` on top of the
 * SwiftShader flags the other runners use (a CPU fallback adapter). With `--enable-gpu`
 * as well, `requestDevice()` fails once the page also has a WebGL context.
 */
import { writeFileSync } from "node:fs"
import { log, open, withTimeout } from "../lib/browser.ts"
import { quantiles } from "../lib/trace.ts"

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? fallback : process.argv[i + 1]!
}
const n = Number(arg("n", "5000"))
const modes = arg("modes", "tgl,webgpu").split(",")

const session = await open({ args: ["--enable-unsafe-webgpu"] })
const rows: Array<Record<string, unknown>> = []
const shots = new Map<string, string>()
const report: Record<string, unknown> = {}
const pages = [
  ...modes.map((mode) => ({ id: mode, url: `typegpu/index.html?n=${n}&mode=${mode}&target=texture`, shot: "#wrap", evaluate: mode === "webgpu" })),
  { id: "glsl-spike", url: `gpu-tiers/index.html?n=${n}&mode=gpu&instanced=0`, shot: "#map", evaluate: false },
  { id: "maplibre", url: `gpu-tiers/index.html?n=${n}&mode=maplibre&vis=paint`, shot: "#map", evaluate: false }
]
try {
  for (const p of pages) {
    const page = await session.browser.newPage({ viewport: { width: 1280, height: 860 } })
    const errors: Array<string> = []
    page.on("pageerror", (e) => errors.push(String(e).slice(0, 600)))
    page.on("console", (m) => m.type() === "error" && errors.push(m.text().slice(0, 600)))
    const entry: Record<string, unknown> = {}
    report[p.id] = entry
    let step = "goto"
    try {
      await withTimeout("goto", 30_000, page.goto(session.url + p.url))
      await withTimeout("spike", 60_000, page.waitForFunction(() => (window as any).__spike !== undefined))
      step = "start"
      await withTimeout("start", 60_000, page.evaluate(() => window.__spike.start))
      entry.info = await page.evaluate(() => window.__spike.info())
      for (const scenario of ["load", "filter", "theme", "select", "pan"]) {
        step = scenario
        const result = await withTimeout(`${p.id} ${scenario}`, 120_000, page.evaluate((s) => window.__spike.run(s), scenario)) as Record<string, Array<number>>
        const m = quantiles(result.toIdleMs ?? result.gaps ?? [])
        const row = { stops: n, mode: p.id, scenario, measure: result.toIdleMs ? "to idle" : "frame gap", medianMs: m.median, maxMs: m.max, samples: m.n }
        rows.push(row)
        log(JSON.stringify(row))
        if (scenario === "load") {
          step = "drawn"
          entry.drawnPixels = await withTimeout("drawn", 20_000, page.evaluate(() => window.__spike.drawn()))
          log(`${p.id}: ${entry.drawnPixels} pixels drawn`)
        }
      }
      step = "evaluate"
      if (p.evaluate) {
        entry.evaluate = await withTimeout("evaluate", 120_000, page.evaluate(() => window.__spike.run("evaluate")))
        log(`${p.id} evaluate: ${JSON.stringify(entry.evaluate)}`)
      }
      step = "pose"
      await withTimeout("pose", 60_000, page.evaluate(() => window.__spike.run("pose")))
      shots.set(p.id, (await page.locator(p.shot).first().screenshot()).toString("base64"))
    } catch (e) {
      entry.error = `at ${step}: ${String(e).slice(0, 600)}`
      log(`${p.id} FAILED: ${entry.error}`)
    }
    if (errors.length) {
      entry.pageErrors = errors.slice(0, 5)
      log(`${p.id} page errors: ${errors.slice(0, 3).join(" | ")}`)
    }
    await page.close()
  }

  // Do the renderers draw the same picture? Each against MapLibre.
  const visual: Record<string, unknown> = {}
  if (shots.has("maplibre")) {
    const page = await session.browser.newPage()
    await page.goto(session.url + "typegpu/blank.html")
    for (const [id, b64] of shots) {
      if (id === "maplibre") continue
      visual[id] = await page.evaluate(async ([a, b]) => {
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
        if (x.width !== y.width || x.height !== y.height) return { sizes: [[x.width, x.height], [y.width, y.height]] }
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
        return { pixels: x.data.length / 4, drawnInMaplibre: drawn, differAtAll: differ, differBy32of255: far, shareOfDrawnDifferingBy32: +(far / Math.max(1, drawn)).toFixed(4) }
      }, [shots.get("maplibre")!, b64])
      log(`visual ${id} vs maplibre: ${JSON.stringify(visual[id])}`)
    }
    await page.close()
  }
  for (const [id, b64] of shots) writeFileSync(new URL(`./shot-${id}.png`, import.meta.url), Buffer.from(b64, "base64"))
  writeFileSync(new URL(`./${arg("out", "results.json")}`, import.meta.url), JSON.stringify({ renderer: "SwiftShader (software WebGL and WebGPU)", stops: n, report, visual, rows }, null, 2))
} finally {
  await session.close()
}
