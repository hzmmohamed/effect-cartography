/**
 * COGP against the other backends on the Backends page, in headless Chromium
 * (SwiftShader): per backend, dataset and zoom, a cold load (empty Cache API,
 * fresh pipeline) and a warm one, with time to MapLibre `idle`, network bytes and
 * requests, and main-thread time: the renderer main thread's `TaskDuration`
 * from CDP `Performance.getMetrics`, read before and after each load (it covers
 * MapLibre's main-thread work, tile cutting done in the page, and GC).
 *
 * Benchmark maps use `fadeDuration: 0` (idle isn't held by the label fade).
 *
 *   node scripts/browser-bench-cogp.ts [--quick]   → ../../experiments/cogp/out/browser.json (capped at 5 minutes)
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { chromium } from "playwright-core"
import { createServer } from "vite"

const quick = process.argv.includes("--quick")
const executablePath = process.env.CHROMIUM ?? process.env.STAGEMAP_CHROMIUM
if (!executablePath) throw new Error("set CHROMIUM or enter the dev shell (STAGEMAP_CHROMIUM)")
const deadline = Date.now() + 5 * 60_000
const log = (...a: Array<unknown>) => console.log(new Date().toISOString().slice(11, 19), ...a)

const within = <A>(p: Promise<A>, ms: number, what: string) =>
  new Promise<A>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms / 1000} s: ${what}`)), ms)
    p.then((a) => (clearTimeout(t), resolve(a)), (e) => (clearTimeout(t), reject(e)))
  })

const server = await createServer({ root: new URL("..", import.meta.url).pathname, server: { port: 0 }, logLevel: "error" })
await server.listen()
const browser = await chromium.launch({ executablePath, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] })
const rows: Array<Record<string, unknown>> = []
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  const errors: Array<string> = []
  page.on("pageerror", (e) => errors.push(String(e)))
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Performance.enable")
  const taskSeconds = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics")
    const get = (n: string) => metrics.find((m: { name: string }) => m.name === n)?.value ?? 0
    return { task: get("TaskDuration"), script: get("ScriptDuration") }
  }
  await within(page.goto(`${server.resolvedUrls!.local[0]}?bench=rows#backends`), 60_000, "open the page")
  await within(page.waitForFunction(() => (window as any).__benchRows, null, { timeout: 60_000 }), 61_000, "page ready")
  log("warm-up load")
  await within(page.evaluate(() => (window as any).__benchRows.warmUp()), 30_000, "warm-up")
  const cases = quick ? [{ stops: 10_000, zoom: 14 }] : [{ stops: 10_000, zoom: 12 }, { stops: 10_000, zoom: 14 }, { stops: 50_000, zoom: 12 }, { stops: 50_000, zoom: 14 }]
  const primaries = ["pmtiles", "flatgeobuf", "cogp", "live"]
  for (const { stops, zoom } of cases) {
    for (const primary of primaries) {
      if (Date.now() > deadline) throw new Error("5-minute cap reached")
      await within(page.evaluate(([p, s]) => (window as any).__benchRows.prepare(p, s), [primary, stops] as const), 30_000, "prepare")
      for (const phase of ["cold", "warm"] as const) {
        const before = await taskSeconds()
        const row = await within(
          page.evaluate(([p, s, z, ph]) => (window as any).__benchRows.load(p, s, z, ph), [primary, stops, zoom, phase] as const),
          30_000,
          `${primary} ${stops} z${zoom} ${phase}`
        )
        const after = await taskSeconds()
        const r = {
          ...row,
          mainMs: Math.round((after.task - before.task) * 1000),
          scriptMs: Math.round((after.script - before.script) * 1000)
        }
        rows.push(r)
        log(`${primary} · ${stops} · z${zoom} · ${phase}: ${Math.round(r.loadMs)} ms to idle, ${(r.bytes / 1024).toFixed(0)} KB in ${r.requests} req, main thread ${r.mainMs} ms${r.error ? ` FAILED ${r.error}` : ""}`)
      }
    }
  }
  if (errors.length) console.error("page errors:\n" + errors.join("\n"))
} finally {
  await browser.close()
  await server.close()
}
console.table(rows.map((r: any) => ({
  n: r.stops, z: r.zoom, backend: r.primary, cache: r.phase, idleMs: Math.round(r.loadMs), kB: +(r.bytes / 1024).toFixed(1),
  req: r.requests, tiles: r.tiles, mainMs: r.mainMs, scriptMs: r.scriptMs, by: Object.keys(r.servedBy ?? {}).join(","), error: r.error ?? ""
})))
const out = new URL("../../../experiments/cogp/out/", import.meta.url)
mkdirSync(out, { recursive: true })
writeFileSync(new URL(quick ? "browser-quick.json" : "browser.json", out), JSON.stringify({ generatedAt: new Date().toISOString(), fadeDuration: 0, rows }, null, 2))
