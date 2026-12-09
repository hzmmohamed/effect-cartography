/**
 * Does the map keep its frames when the page's main thread is busy?
 *
 *   ?where=main|worker   where the renderer (gpu-tiers/Renderer.ts) runs
 *   ?jank=120            block the main thread for this many ms out of every 200 (0 = idle page)
 *   ?n=50000
 *
 * In `worker`, the canvas is handed over with transferControlToOffscreen and the
 * columns are transferred, not copied.
 */
import { generate } from "../../apps/demo/src/data.ts"
import * as Renderer from "../gpu-tiers/Renderer.ts"
import { play, program, type Report } from "./scene.ts"

const q = new URLSearchParams(location.search)
const where = q.get("where") === "worker" ? "worker" : "main"
const jank = Number(q.get("jank") ?? 0)
const n = Number(q.get("n") ?? 50_000)
const MS = 3000

const canvas = document.getElementById("map") as HTMLCanvasElement
const columns = Renderer.toColumns(program, generate(n).stops, "id")

const run = async (): Promise<Report & { blockedMs: number; transferMs?: number }> => {
  let blockedMs = 0
  const timer = jank > 0
    ? setInterval(() => {
      // stands in for app work: a render pass, a big JSON.parse, a reducer
      const until = performance.now() + jank
      while (performance.now() < until) { /* busy */ }
      blockedMs += jank
    }, 200)
    : undefined
  try {
    if (where === "main") return { ...(await play(canvas.getContext("webgl2", { antialias: false })!, columns, MS)), blockedMs }
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })
    const offscreen = canvas.transferControlToOffscreen()
    const buffers = [columns.positions.buffer, ...Object.values(columns.attributes).map((a) => a.buffer)]
    const t0 = performance.now()
    const done = new Promise<Report>((resolve) => (worker.onmessage = (e) => resolve(e.data)))
    worker.postMessage({ canvas: offscreen, columns, ms: MS }, [offscreen, ...buffers])
    const transferMs = performance.now() - t0
    return { ...(await done), blockedMs, transferMs }
  } finally {
    clearInterval(timer)
  }
}

declare global {
  interface Window {
    __offscreen: Promise<Report & { blockedMs: number; transferMs?: number }>
  }
}
window.__offscreen = run()
