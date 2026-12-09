/**
 * Profile each interaction of the staged demo style in headless Chromium.
 * One trace per interaction: V8 CPU samples for every thread (main and the
 * MapLibre workers) plus per-thread task time, including the GPU process.
 *
 *   node profile/run.ts [--n 50000] [--vis paint|filter] [--fade 300] [--only load,pan14] [--top 25] [--other] [--raw]
 *
 * STAGEMAP_MAPLIBRE_DEV=1 uses MapLibre's unminified build, so frames have names
 * (slower: it keeps assertions). Results go to profile/results/.
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { log, open, withTimeout } from "../lib/browser.ts"
import { analyse, quantiles, top, type Category } from "../lib/trace.ts"
import { categories } from "./categories.ts"

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? fallback : process.argv[i + 1]!
}
const n = Number(arg("n", "50000"))
const vis = arg("vis", "paint")
const fade = arg("fade", "300")
const only = arg("only", "load,redraw,pan12,pan14,zoom,filter,theme,select,hover").split(",")
const topN = Number(arg("top", "0"))
const dev = process.env.STAGEMAP_MAPLIBRE_DEV === "1"

const session = await open()
const out: Record<string, unknown> = { n, vis, fadeMs: Number(fade), maplibre: dev ? "dev build" : "production build", renderer: "SwiftShader (software WebGL)" }
try {
  const page = await session.browser.newPage({ viewport: { width: 1280, height: 860 } })
  page.on("pageerror", (e) => log("page error:", String(e)))
  await withTimeout("goto", 30_000, page.goto(`${session.url}profile/index.html?n=${n}&vis=${vis}&fade=${fade}${dev ? "&dev=1" : ""}`))
  await withTimeout("map load", 30_000, page.waitForFunction(() => (window as any).__p !== undefined))
  await withTimeout("map load", 30_000, page.evaluate(() => window.__p.ready))
  log(`ready: ${n} stops, visibleWhen=${vis}, fade=${fade} ms, ${out.maplibre}`)

  const run = (name: string) => withTimeout(name, 60_000, page.evaluate((s) => window.__p.run(s), name)) as Promise<any>

  for (const name of only) {
    if (name !== "load" && !("load" in out) && !(out as any).__loaded) {
      await run("load")
      ;(out as any).__loaded = true
    }
    if (name === "hover") await run("hoverPrep")
    await session.browser.startTracing(page, {
      categories: ["toplevel", "devtools.timeline", "v8.execute", "disabled-by-default-v8.cpu_profiler", "disabled-by-default-v8.cpu_profiler.hires", "blink.user_timing", "__metadata"]
    })
    // starting the profiler is work of its own; let it finish before the part that counts
    await page.waitForTimeout(400)
    await withTimeout("poke", 30_000, page.evaluate(() => window.__p.poke()))
    await page.waitForTimeout(400)
    await page.evaluate(() => performance.mark("scenario-start"))
    const t0 = Date.now()
    let result: any
    if (name === "hover") {
      // a real pointer: 240 moves along a zig-zag across the map, one per frame
      for (let i = 0; i < 240; i++) {
        const x = 100 + ((i * 9) % 1000)
        const y = 150 + 500 * Math.abs(((i / 60) % 2) - 1)
        await page.mouse.move(x, y)
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)))
      }
      result = await run("hoverDone")
    } else {
      result = await run(name)
    }
    const wallMs = Date.now() - t0
    await page.evaluate(() => performance.mark("scenario-end"))
    const trace = JSON.parse((await withTimeout("stopTracing", 60_000, session.browser.stopTracing())).toString())
    if (process.argv.includes("--raw")) {
      mkdirSync(new URL("../out/", import.meta.url), { recursive: true })
      writeFileSync(new URL(`../out/trace-${name}-${n}-${vis}.json`, import.meta.url), JSON.stringify(trace))
    }
    const summary = analyse(trace, categories as ReadonlyArray<Category>)
    const measured = Object.fromEntries(Object.entries(result ?? {}).map(([k, v]) => [k, quantiles(v as Array<number>)]))
    const threads = summary.threads.filter((t) => t.activeMs > 1).map((t) => ({
      thread: t.thread,
      activeMs: +t.activeMs.toFixed(1),
      categories: Object.fromEntries(top(t.category, 30)),
      uncategorised: top(t.uncategorised, 12),
      ...(topN ? { self: top(t.self, topN), inclusive: top(t.inclusive, topN) } : {})
    }))
    out[name] = { wallMs, measured, threads, tasks: summary.tasks }
    log(`\n== ${name}: ${wallMs} ms wall`)
    log(JSON.stringify(measured))
    for (const t of threads) {
      log(`  ${t.thread}: ${t.activeMs} ms sampled JS`)
      for (const [c, ms] of Object.entries(t.categories)) log(`     ${String(ms).padStart(8)}  ${c}`)
      if (process.argv.includes("--other")) for (const [k, v] of t.uncategorised) log(`         other: ${String(v).padStart(7)}  ${k}`)
      if (topN) {
        log("    self:")
        for (const [k, v] of t.self!) log(`     ${String(v).padStart(8)}  ${k}`)
        log("    inclusive:")
        for (const [k, v] of t.inclusive!) log(`     ${String(v).padStart(8)}  ${k}`)
      }
    }
    for (const t of summary.tasks.slice(0, 6)) log(`  tasks ${t.thread} (pid ${t.pid}): busy ${t.busyMs.toFixed(0)} ms, longest ${t.longest.join(", ")}, >50ms: ${t.over50}`)
  }
  delete (out as any).__loaded
  mkdirSync(new URL("./results/", import.meta.url), { recursive: true })
  writeFileSync(new URL(`./results/profile-${n}-${vis}-fade${fade}${dev ? "-dev" : ""}.json`, import.meta.url), JSON.stringify(out, null, 2))
} finally {
  await session.close()
}
