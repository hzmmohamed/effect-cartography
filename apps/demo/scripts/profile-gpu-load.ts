/**
 * What the main thread does while the GPU tab loads its data: a Chrome trace
 * (V8 sampling profiler) of `driver.load()`, then, for every main-thread task
 * over 50 ms (`--over`) inside it, the functions its samples landed in (self time and
 * inclusive time). Headless Chromium (SwiftShader); `fadeDuration: 0`.
 *
 *   node scripts/profile-gpu-load.ts [--n 200000] [--target gpu|maplibre] [--query worker=off&defer=off] [--over 50] [--zoom 14] [--json out.json]
 *
 * `--zoom 14`: after the load, jump to that zoom and profile that too (the
 * labels' deferred hand-off happens there).
 *
 * The load is marked in the page (`stagemap-load:start` / `:end`, driver.ts),
 * so only tasks between the marks count. Capped at 3 minutes.
 */
import { writeFileSync } from "node:fs"
import { chromium } from "playwright-core"
import { serve } from "./serve-gpu-remote.ts"

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? fallback : process.argv[i + 1]!
}
const n = Number(arg("n", "200000"))
const target = arg("target", "gpu")
const out = arg("json", "")
const extra = arg("query", "")
const over = Number(arg("over", "50"))
const zoomTo = arg("zoom", "")
const executablePath = process.env.CHROMIUM ?? process.env.STAGEMAP_CHROMIUM
if (!executablePath) throw new Error("set CHROMIUM or enter the dev shell (STAGEMAP_CHROMIUM)")
const stamp = () => new Date().toISOString().slice(11, 19)
const say = (s: string) => process.stdout.write(`${stamp()} ${s}\n`)
const within = <A>(label: string, ms: number, p: Promise<A>) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out: ${label}`)), ms))])

const cap = setTimeout(() => {
  console.error(`${stamp()} giving up after 3 minutes`)
  process.exit(2)
}, 180_000)
const server = await serve({ port: 0, onResults: () => {} })
const browser = await chromium.launch({ executablePath, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] })
try {
  const page = await browser.newPage({ viewport: { width: 1300, height: 1100 } })
  page.on("pageerror", (e) => say(`page error: ${String(e)}`))
  await browser.startTracing(page, {
    categories: ["toplevel", "devtools.timeline", "v8.execute", "disabled-by-default-v8.cpu_profiler", "blink.user_timing", "__metadata"]
  })
  say(`loading ${target} at ${n.toLocaleString()} stops under a trace`)
  await page.goto(`${server.resolvedUrls!.local[0]}?embed&target=${target}&instanced=off&n=${n}&fade=0${extra ? `&${extra}` : ""}#gpu`)
  await within("driver", 60_000, page.waitForFunction(() => Boolean(window.__gpu), undefined, { polling: 100 }))
  const timing = await within("load", 120_000, page.evaluate(() => window.__gpu!.loaded))
  const stats = await page.evaluate(() => window.__gpu!.driver.live.gpu?.stats ?? null)
  say(`loaded: ${timing.ms.toFixed(0)} ms to idle, page long tasks ${timing.longTasks}, longest ${timing.longestMs.toFixed(0)} ms`)
  await page.waitForTimeout(300)
  const zoomed = zoomTo
    ? await within("zoom", 60_000, page.evaluate(async (z) => {
      const d = window.__gpu!.driver
      performance.mark("stagemap-zoom:start")
      const t0 = performance.now()
      await new Promise((resolve) => {
        d.map.once("idle", resolve)
        d.map.jumpTo({ zoom: z })
      })
      const ms = performance.now() - t0
      performance.mark("stagemap-zoom:end")
      await new Promise((r) => setTimeout(r, 50))
      return { ms, breakdown: d.breakdown() }
    }, Number(zoomTo)))
    : undefined
  if (zoomed) say(`zoomed to ${zoomTo}: ${zoomed.ms.toFixed(0)} ms to idle; MapLibre hand-off ${zoomed.breakdown?.handoffMs?.toFixed(1) ?? "none"} ms`)
  await page.waitForTimeout(300)
  const trace = JSON.parse((await within("stopTracing", 60_000, browser.stopTracing())).toString()) as { traceEvents: Array<any> }
  say(`trace: ${trace.traceEvents.length.toLocaleString()} events`)

  // ── the analysis ──
  const ev = trace.traceEvents
  const mark = (name: string) => ev.find((e) => e.cat?.includes("blink.user_timing") && e.name === name)?.ts as number | undefined
  const names = new Map<string, string>()
  for (const e of ev) if (e.ph === "M" && e.name === "thread_name") names.set(`${e.pid}:${e.tid}`, e.args.name)
  const markPid = ev.find((e) => e.name === "stagemap-load:start")!.pid
  const mainKey = [...names].find(([k, v]) => v === "CrRendererMain" && k.startsWith(`${markPid}:`))![0]
  // samples on the main thread, with their absolute time
  const [pid, tid] = mainKey.split(":").map(Number)
  const profile = ev.find((e) => e.name === "Profile" && e.pid === pid && e.tid === tid)
  const nodes = new Map<number, { fn: string; url: string; line: number; parent?: number }>()
  const samples: Array<{ t: number; id: number; ms: number }> = []
  let clock = profile.args.data.startTime as number
  for (const c of ev.filter((e) => e.name === "ProfileChunk" && e.pid === pid && e.id === profile.id).sort((a, b) => a.ts - b.ts)) {
    const d = c.args.data
    for (const nd of d.cpuProfile?.nodes ?? []) nodes.set(nd.id, { fn: nd.callFrame.functionName, url: nd.callFrame.url ?? "", line: nd.callFrame.lineNumber ?? 0, parent: nd.parent })
    const ss: Array<number> = d.cpuProfile?.samples ?? []
    const ds: Array<number> = d.timeDeltas ?? []
    for (let i = 0; i < ss.length; i++) {
      clock += ds[i] ?? 0
      samples.push({ t: clock, id: ss[i]!, ms: Math.max(0, ds[i + 1] ?? ds[i] ?? 0) / 1000 })
    }
  }
  const label = (id: number) => {
    const f = nodes.get(id)!
    return `${f.fn || "(anonymous)"} ${f.url.replace(/^.*\/(?=[^/]+$)/, "").replace(/\?.*$/, "")}:${f.line + 1}`
  }
  const breakdown = (t0: number, t1: number) => {
    const self = new Map<string, number>()
    const incl = new Map<string, number>()
    for (const s of samples) {
      if (s.t < t0 || s.t > t1) continue
      const leaf = label(s.id)
      self.set(leaf, (self.get(leaf) ?? 0) + s.ms)
      const seen = new Set<string>()
      for (let cur: number | undefined = s.id; cur !== undefined; cur = nodes.get(cur)?.parent) {
        const k = label(cur)
        if (seen.has(k)) continue
        seen.add(k)
        incl.set(k, (incl.get(k) ?? 0) + s.ms)
      }
    }
    const top = (m: Map<string, number>, k: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, k).map(([f, ms]) => `${ms.toFixed(1).padStart(7)} ms  ${f}`)
    return { self: top(self, 14), inclusive: top(incl, 26) }
  }
  /** Main-thread tasks between two marks, the long ones with their profile. */
  const windowed = (name: string) => {
    const from = mark(`${name}:start`)
    const to = mark(`${name}:end`)
    if (from === undefined || to === undefined) throw new Error(`${name} marks not in the trace`)
    const tasks = ev
      .filter((e) => e.ph === "X" && (e.name === "RunTask" || e.name === "ThreadControllerImpl::RunTask") && `${e.pid}:${e.tid}` === mainKey && e.ts + e.dur >= from && e.ts <= to)
      .map((e) => ({ ts: e.ts as number, ms: e.dur / 1000 }))
      .sort((a, b) => b.ms - a.ms)
    return {
      ms: (to - from) / 1000,
      mainTasks: { count: tasks.length, busyMs: tasks.reduce((a, t) => a + t.ms, 0), longest: tasks.slice(0, 6).map((t) => +t.ms.toFixed(1)) },
      long: tasks.filter((t) => t.ms > over).map((t) => ({ startMs: +((t.ts - from) / 1000).toFixed(1), ms: +t.ms.toFixed(1), ...breakdown(t.ts, t.ts + t.ms * 1000) }))
    }
  }
  const report = {
    n,
    target,
    query: extra,
    loadMs: timing.ms,
    stats,
    load: windowed("stagemap-load"),
    zoom: zoomed && { to: Number(zoomTo), ...zoomed, ...windowed("stagemap-zoom") }
  }
  for (const [what, w] of [["load", report.load], [`zoom to ${zoomTo}`, report.zoom]] as const) {
    if (!w) continue
    say(`main thread during ${what}: ${w.mainTasks.count} tasks, ${w.mainTasks.busyMs.toFixed(0)} ms busy, longest ${w.mainTasks.longest.join(", ")} ms`)
    for (const t of w.long) {
      say(`── task of ${t.ms} ms at +${t.startMs} ms ──`)
      process.stdout.write("  self:\n" + t.self.map((l) => `    ${l}`).join("\n") + "\n")
      process.stdout.write("  inclusive:\n" + t.inclusive.map((l) => `    ${l}`).join("\n") + "\n")
    }
  }
  if (out) writeFileSync(out, JSON.stringify(report, null, 2))
} finally {
  clearTimeout(cap)
  await browser.close()
  await server.close()
}
// Something Vite leaves behind keeps Node alive for minutes after close(): end here.
process.exit(process.exitCode ?? 0)
