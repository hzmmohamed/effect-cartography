/**
 * The gpu-tiers spike, driven from a page instead of Playwright, so it runs in
 * a real browser on a real GPU (e.g. another machine on the tailnet). Each case
 * runs in a visible iframe; long tasks come from PerformanceObserver; results
 * are POSTed to /__results, which serve-remote.ts writes to results-hazel.json.
 *
 * It measures less than run.ts (no CDP trace, so no worker or GPU-process
 * busy time) but on hardware that matters: time to idle and frame gaps.
 */
type Spike = { start: Promise<void>; run(name: string): Promise<Record<string, Array<number>>>; info(): unknown; drawn(): Promise<number> }

const counts = new URLSearchParams(location.search).has("quick") ? [5_000] : [50_000, 200_000]
const modes = [
  { id: "maplibre", query: "mode=maplibre" },
  { id: "gpu", query: "mode=gpu&instanced=0" },
  { id: "gpu-instanced", query: "mode=gpu&instanced=1" }
]
const scenarios = ["load", "filter", "theme", "select", "pan"]

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const say = (s: string) => ($("status").textContent = s)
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

const quantiles = (xs: Array<number>) => {
  const s = [...xs].sort((a, b) => a - b)
  return { median: s.length ? s[Math.floor(s.length / 2)]! : NaN, max: s.length ? s[s.length - 1]! : NaN, n: s.length }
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

const run = async () => {
  $<HTMLButtonElement>("go").disabled = true
  const rows: Array<Record<string, unknown>> = []
  const infos: Record<string, unknown> = {}
  const drawnPixels: Record<string, number> = {}
  const t0 = performance.now()
  for (const n of counts) {
    for (const mode of modes) {
      say(`Loading ${mode.id} at ${n.toLocaleString()} stops…`)
      const win = await load(`./index.html?n=${n}&${mode.query}&vis=paint`)
      const spike = await within("spike", 60_000, (async () => {
        while (!(win as any).__spike) await new Promise((r) => setTimeout(r, 50))
        return (win as any).__spike as Spike
      })())
      await within("start", 60_000, spike.start)
      if (mode.id !== "maplibre") infos[mode.id] = spike.info()
      for (const scenario of scenarios) {
        say(`${mode.id} · ${n.toLocaleString()} stops · ${scenario}`)
        const tasks: Array<number> = []
        const PO = (win as any).PerformanceObserver as typeof PerformanceObserver
        const obs = new PO((list) => { for (const e of list.getEntries()) tasks.push(e.duration) })
        try { obs.observe({ type: "longtask", buffered: false }) } catch { /* not supported */ }
        let result: Record<string, Array<number>> = {}
        let error: string | undefined
        try {
          result = await within(`${mode.id} ${scenario}`, 120_000, spike.run(scenario))
        } catch (e) {
          error = String(e)
        }
        obs.disconnect()
        const q = quantiles(result.toIdleMs ?? result.gaps ?? [])
        const row = {
          stops: n, mode: mode.id, scenario, measure: result.toIdleMs ? "to idle" : "frame gap",
          medianMs: q.median, maxMs: q.max, samples: q.n,
          longTasks: tasks.length, longestTaskMs: tasks.length ? Math.max(...tasks) : 0, error
        }
        if (scenario === "load") {
          // did this renderer draw anything on this GPU? if not, its timings are void
          const pixels = await within("drawn", 10_000, spike.drawn()).catch(() => -1)
          drawnPixels[`${mode.id}@${n}`] = pixels
          if (pixels === 0) addRow([n, mode.id, "DREW NOTHING: timings void", NaN, NaN, 0, 0, 0])
        }
        rows.push(row)
        addRow([n, mode.id, `${scenario}${error ? " (failed)" : ""}`, q.median, q.max, q.n, tasks.length, row.longestTaskMs])
      }
    }
  }
  frame.src = "about:blank"
  const body = {
    renderer: gpuName,
    userAgent: navigator.userAgent,
    devicePixelRatio: devicePixelRatio,
    viewport: [innerWidth, innerHeight],
    totalSeconds: Math.round((performance.now() - t0) / 1000),
    compiledLayer: infos,
    drawnPixels,
    rows
  }
  say("Sending results…")
  const res = await fetch("/__results", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  say(res.ok ? `Done in ${body.totalSeconds} s. Results sent; you can close this tab.` : `Done, but sending failed (${res.status}). Copy the table above.`)
}

$("go").addEventListener("click", () => void run().catch((e) => say(`Failed: ${String(e)}`)))
export {}
