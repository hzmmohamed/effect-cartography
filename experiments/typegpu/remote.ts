/**
 * The TypeGPU spike on a real GPU, driven from a page (the gpu-tiers/remote.ts
 * pattern): each case runs in a visible iframe, results are POSTed to
 * /__results, which serve-remote.ts writes to results-hazel.json.
 *
 *   ?quick           5,000 stops only
 *   ?auto            start without the button (the headless check)
 *   ?target=texture  WebGPU draws to a texture (headless Chromium cannot present WebGPU to a canvas)
 *
 * It first reports whether WebGPU is there at all (`navigator.gpu`, the adapter),
 * and checks drawn pixels for every mode before its timings count.
 */
type Spike = { start: Promise<void>; run(name: string): Promise<Record<string, any>>; info(): unknown; drawn(): Promise<number> }

const params = new URLSearchParams(location.search)
const counts = params.has("quick") ? [5_000] : [50_000, 200_000]
const texture = params.get("target") === "texture" ? "&target=texture" : ""
const modes = [
  { id: "maplibre", page: "../gpu-tiers/index.html", query: "mode=maplibre&vis=paint", extra: [] as Array<string> },
  { id: "glsl", page: "../gpu-tiers/index.html", query: "mode=gpu&instanced=0", extra: [] },
  { id: "glsl-instanced", page: "../gpu-tiers/index.html", query: "mode=gpu&instanced=1", extra: [] },
  { id: "typegpu-gl", page: "./index.html", query: "mode=tgl", extra: ["frameCost"] },
  { id: "typegpu-webgpu", page: "./index.html", query: `mode=webgpu${texture}`, extra: ["frameCost", "evaluate"] }
]
const scenarios = ["load", "filter", "theme", "select", "pan"]

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const say = (s: string) => ($("status").textContent = s)
const frame = $<HTMLIFrameElement>("frame")

const within = <A>(label: string, ms: number, p: Promise<A>) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out: ${label}`)), ms))])

const webglName = (() => {
  const gl = document.createElement("canvas").getContext("webgl2")
  if (!gl) return "no WebGL2"
  const ext = gl.getExtension("WEBGL_debug_renderer_info")
  return ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER))
})()

/** Is WebGPU here, and on what? */
const webgpu = (async () => {
  const gpu = (navigator as any).gpu as GPU | undefined
  if (!gpu) return { available: false, reason: isSecureContext ? "navigator.gpu is missing" : "navigator.gpu is missing: this page is not a secure context (use localhost through an SSH tunnel, or https)" }
  try {
    const adapter = await within("requestAdapter", 10_000, gpu.requestAdapter())
    if (!adapter) return { available: false, reason: "requestAdapter() returned null" }
    const i = adapter.info
    return {
      available: true,
      adapter: { vendor: i.vendor, architecture: i.architecture, device: i.device, description: i.description, isFallbackAdapter: (i as any).isFallbackAdapter },
      preferredCanvasFormat: gpu.getPreferredCanvasFormat(),
      features: [...adapter.features].sort(),
      limits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize, maxBufferSize: adapter.limits.maxBufferSize }
    }
  } catch (e) {
    return { available: false, reason: String(e) }
  }
})()
void webgpu.then((w) => {
  $("gpu").textContent = `WebGL: ${webglName}\nWebGPU: ${w.available ? JSON.stringify((w as any).adapter) : `not available (${(w as any).reason})`}\ndevicePixelRatio: ${devicePixelRatio}`
})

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
  const failures: Record<string, string> = {}
  const evaluate: Array<unknown> = []
  const t0 = performance.now()
  /** One mode at one size. False when it did not start or drew nothing. */
  const runMode = async (n: number, mode: (typeof modes)[number]): Promise<boolean> => {
      let drew = true
      say(`Loading ${mode.id} at ${n.toLocaleString()} stops…`)
      let spike: Spike
      let win: Window
      try {
        win = await load(`${mode.page}?n=${n}&${mode.query}`)
        spike = await within("spike", 60_000, (async () => {
          while (!(win as any).__spike) await new Promise((r) => setTimeout(r, 50))
          return (win as any).__spike as Spike
        })())
        await within("start", 60_000, spike.start)
      } catch (e) {
        // e.g. no WebGPU adapter: say so and go on with the other modes
        failures[`${mode.id}@${n}`] = String(e)
        addRow([n, mode.id, `did not start: ${String(e).slice(0, 80)}`, NaN, NaN, 0, 0, 0])
        return false
      }
      if (mode.id !== "maplibre") infos[mode.id] = spike.info()
      for (const scenario of [...scenarios, ...mode.extra]) {
        say(`${mode.id} · ${n.toLocaleString()} stops · ${scenario}`)
        const tasks: Array<number> = []
        const PO = (win as any).PerformanceObserver as typeof PerformanceObserver
        const obs = new PO((list) => { for (const e of list.getEntries()) tasks.push(e.duration) })
        try { obs.observe({ type: "longtask", buffered: false }) } catch { /* not supported */ }
        let result: Record<string, any> = {}
        let error: string | undefined
        try {
          result = await within(`${mode.id} ${scenario}`, 120_000, spike.run(scenario))
        } catch (e) {
          error = String(e)
        }
        obs.disconnect()
        if (scenario === "evaluate") {
          evaluate.push(result)
          const ms = (r: any, key: string) => (r?.runs ? quantiles(r.runs.map((x: any) => x[key])).median : NaN)
          addRow([n, "evaluate: js", error ?? result.js?.failed ?? "all features, to bytes", ms(result.js, "evaluate"), NaN, result.js?.runs?.length ?? 0, 0, 0])
          addRow([n, "evaluate: gpu", error ?? result.gpu?.failed ?? "dispatch + read back", ms(result.gpu, "evaluate"), NaN, result.gpu?.runs?.length ?? 0, 0, 0])
          continue
        }
        const q = quantiles(result.toIdleMs ?? result.gaps ?? result.frameMs ?? [])
        const row = {
          stops: n, mode: mode.id, scenario, measure: result.toIdleMs ? "to idle" : result.gaps ? "frame gap" : "frame, GPU finished",
          medianMs: q.median, maxMs: q.max, samples: q.n,
          longTasks: tasks.length, longestTaskMs: tasks.length ? Math.max(...tasks) : 0, error
        }
        if (scenario === "load") {
          // did this renderer draw anything on this GPU? if not, its timings are void
          const pixels = await within("drawn", 20_000, spike.drawn()).catch(() => -1)
          drawnPixels[`${mode.id}@${n}`] = pixels
          if (pixels <= 0) addRow([n, mode.id, pixels === 0 ? "DREW NOTHING: timings void" : "could not read pixels back", NaN, NaN, 0, 0, 0])
          drew = pixels > 0
        }
        rows.push(row)
        addRow([n, mode.id, `${scenario}${error ? " (failed)" : ""}`, q.median, q.max, q.n, tasks.length, row.longestTaskMs])
      }
      return drew
  }
  for (const n of counts) {
    for (const mode of modes) {
      const ok = await runMode(n, mode)
      // The overlay canvas is the one path no headless run could exercise. If it fails here,
      // the same pipeline drawn to a texture still says whether WebGPU itself works.
      if (!ok && mode.id === "typegpu-webgpu" && !texture) {
        await runMode(n, { ...mode, id: "typegpu-webgpu-texture", query: "mode=webgpu&target=texture" })
      }
    }
  }
  frame.src = "about:blank"
  const body = {
    renderer: webglName,
    webgpu: await webgpu,
    userAgent: navigator.userAgent,
    devicePixelRatio,
    isSecureContext,
    viewport: [innerWidth, innerHeight],
    totalSeconds: Math.round((performance.now() - t0) / 1000),
    compiledLayer: infos,
    drawnPixels,
    failures,
    evaluate,
    rows
  }
  say("Sending results…")
  const res = await fetch("/__results", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  say(res.ok ? `Done in ${body.totalSeconds} s. Results sent; you can close this tab.` : `Done, but sending failed (${res.status}). Copy the table above.`)
}

const go = () => void run().catch((e) => say(`Failed: ${String(e)}`))
$("go").addEventListener("click", go)
if (params.has("auto")) go()
export {}
