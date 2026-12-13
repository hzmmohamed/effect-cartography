// The GPU tab's benchmark, driven from a page instead of Playwright, so it runs
// in a real browser on a real GPU (another machine on the tailnet). Each case
// loads the GPU tab in a visible iframe and calls its driver; the results are
// POSTed to /__results (scripts/serve-gpu-remote.ts writes them to a file).
//
// A mode that drew nothing (pixels read back from the frame after load) gets
// no timings: an empty draw is fast and means nothing.
//
//   ?quick                      5k stops only
//   ?counts=50000,200000        stop counts (default)
//   ?modes=maplibre,gpu,gpu-instanced,gpu-baseline
//                               gpu-baseline: the gpu target with columns on the main thread and the
//                               stops handed to MapLibre at once (the load path before the worker and
//                               the deferral); load only
//   ?auto                       start without the button (headless runs)
//   ?fade=default               keep MapLibre's 300 ms label fade (default: off, fadeDuration 0, noted in the results)
import type { Driver, Timing } from "./driver.ts"
import { routeFor } from "./driver.ts"

const q = new URLSearchParams(location.search)
const counts = q.has("quick") ? [5_000] : (q.get("counts") ?? "50000,200000").split(",").map(Number)
const allModes: ReadonlyArray<{ readonly id: string; readonly query: string; readonly loadOnly?: boolean }> = [
  { id: "maplibre", query: "target=maplibre" },
  { id: "gpu", query: "target=gpu&instanced=off" },
  { id: "gpu-instanced", query: "target=gpu&instanced=on" },
  // last: a third 200k page before gpu's scenarios made their timings erratic in headless runs (1 s outliers)
  { id: "gpu-baseline", query: "target=gpu&instanced=off&worker=off&defer=off", loadOnly: true }
]
const wanted = (q.get("modes") ?? allModes.map((m) => m.id).join(",")).split(",")
const modes = allModes.filter((m) => wanted.includes(m.id))
const fade = q.get("fade") === "default" ? "" : "&fade=0"

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const say = (s: string) => {
  $("status").textContent = s
  console.log(`[gpu-remote] ${s}`)
}
const frame = $<HTMLIFrameElement>("frame")

const gpuName = (() => {
  const gl = document.createElement("canvas").getContext("webgl2")
  if (!gl) return "no WebGL2"
  const ext = gl.getExtension("WEBGL_debug_renderer_info")
  return ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER))
})()
$("gpu").textContent = `GPU: ${gpuName}`

const within = <A>(label: string, ms: number, p: Promise<A>) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out: ${label}`)), ms))])

const load = (src: string) =>
  new Promise<Window>((resolve) => {
    frame.onload = () => resolve(frame.contentWindow!)
    frame.src = src
  })

const quantiles = (xs: ReadonlyArray<number>) => {
  const s = [...xs].sort((a, b) => a - b)
  return { median: s.length ? s[Math.floor(s.length / 2)]! : Number.NaN, max: s.length ? s[s.length - 1]! : Number.NaN, n: s.length }
}

const addRow = (cells: Array<string | number>) => {
  const tr = document.createElement("tr")
  for (const c of cells) {
    const td = document.createElement("td")
    td.textContent = typeof c === "number" ? (Number.isFinite(c) ? c.toFixed(1) : "–") : c
    tr.append(td)
  }
  $("out").querySelector("tbody")!.append(tr)
}

type Scenario = (d: Driver) => Promise<{ readonly samples: ReadonlyArray<number>; readonly timings: ReadonlyArray<Timing> }>
const repeat = (times: number, act: (d: Driver, i: number) => Promise<Timing>): Scenario => async (d) => {
  const timings: Array<Timing> = []
  for (let i = 0; i < times; i++) timings.push(await act(d, i))
  return { samples: timings.map((t) => t.ms), timings }
}
const scenarios: ReadonlyArray<readonly [string, Scenario]> = [
  ["filter", repeat(6, (d, i) => d.filter(routeFor(i)))],
  ["theme", repeat(6, (d, i) => d.theme(i % 2 ? "light" : "dark"))],
  ["select", repeat(20, (d, i) => d.select(d.ids[(i * 7919) % d.ids.length]!))],
  ["hover", repeat(20, (d, i) => d.hover(d.ids[(i * 104_729) % d.ids.length]!))],
  ["pan", async (d) => ({ samples: await d.pan(), timings: [] })]
]

const run = async () => {
  $<HTMLButtonElement>("go").disabled = true
  const rows: Array<Record<string, unknown>> = []
  const drawnPixels: Record<string, number> = {}
  const layers: Record<string, unknown> = {}
  const t0 = performance.now()
  for (const n of counts) {
    for (const mode of modes) {
      const key = `${mode.id}@${n}`
      say(`Loading ${mode.id} at ${n.toLocaleString()} stops…`)
      const win = await load(`./?embed&${mode.query}&n=${n}${fade}#gpu`)
      const gpu = await within("page", 60_000, (async () => {
        while (!(win as Window).__gpu) await new Promise((r) => setTimeout(r, 50))
        return (win as Window).__gpu!
      })())
      const push = (scenario: string, measure: string, samples: ReadonlyArray<number>, timings: ReadonlyArray<Timing>, error?: string) => {
        const qs = quantiles(samples)
        const longTasks = timings.reduce((s, t) => s + t.longTasks, 0)
        const longestTaskMs = timings.reduce((m, t) => Math.max(m, t.longestMs), 0)
        const row = { stops: n, mode: mode.id, scenario, measure, medianMs: qs.median, maxMs: qs.max, samples: qs.n, longTasks, longestTaskMs, error }
        rows.push(row)
        addRow([n, mode.id, `${scenario}${error ? ` (${error})` : ""}`, qs.median, qs.max, qs.n, longTasks, longestTaskMs])
      }
      let loaded: Timing
      try {
        loaded = await within(`${key} load`, 120_000, gpu.loaded)
      } catch (e) {
        push("load", "to idle", [], [], String(e))
        continue
      }
      // did this renderer draw anything on this GPU? if not, its timings are void
      const pixels = await within("drawn", 15_000, gpu.driver.drawn()).catch(() => -1)
      drawnPixels[key] = pixels
      if (pixels === 0) {
        addRow([n, mode.id, "DREW NOTHING: timings void", Number.NaN, Number.NaN, 0, 0, 0])
        rows.push({ stops: n, mode: mode.id, scenario: "load", error: "drew nothing", drawnPixels: 0 })
        continue
      }
      push("load", "to idle", [loaded.ms], [loaded])
      const parts = gpu.driver.breakdown()
      if (parts) rows[rows.length - 1] = { ...rows[rows.length - 1], breakdown: parts }
      layers[key] = gpu.driver.live.gpu?.stats ?? null
      if (mode.loadOnly) continue
      for (const [name, scenario] of scenarios) {
        say(`${mode.id} · ${n.toLocaleString()} stops · ${name}`)
        try {
          const r = await within(`${key} ${name}`, 120_000, scenario(gpu.driver))
          push(name, name === "pan" ? "frame gap" : "to idle", r.samples, r.timings)
          // still drawing? an empty frame is fast and would make these timings mean nothing
          const after = await within("drawn", 15_000, gpu.driver.drawn()).catch(() => -1)
          rows[rows.length - 1] = { ...rows[rows.length - 1], drawnAfter: after }
          if (after === 0) console.warn(`[gpu-remote] ${key} drew nothing after ${name}`)
        } catch (e) {
          push(name, "to idle", [], [], String(e))
        }
      }
    }
  }
  frame.src = "about:blank"
  const body = {
    renderer: gpuName,
    userAgent: navigator.userAgent,
    devicePixelRatio,
    viewport: [innerWidth, innerHeight],
    totalSeconds: Math.round((performance.now() - t0) / 1000),
    note: `time to idle at z12; ${fade ? "fadeDuration: 0 (the label fade would add ~300 ms to every change the labels read, on both targets)" : "MapLibre's default label fade (300 ms)"}`,
    drawnPixels,
    layers,
    rows
  }
  say("Sending results…")
  const res = await fetch("/__results", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  say(res.ok ? `Done in ${body.totalSeconds} s. Results sent; you can close this tab.` : `Done, but sending failed (${res.status}). Copy the table above.`)
}

$("go").addEventListener("click", () => void run().catch((e) => say(`Failed: ${String(e)}`)))
if (q.has("auto")) $("go").click()
