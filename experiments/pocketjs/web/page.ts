/**
 * The session of `tape/Session.ts`, live in a browser: the same pure update,
 * the same PocketJS wasm core, a canvas instead of a PNG.
 *
 * `window.__pocket` is what the headless runner uses: `replay(tape)` returns
 * the per-frame hashes, to be compared with the ones Node recorded.
 */
import type { Modules } from "../lib/core.ts"
import { boot, H, maskAt, type Tape, W, type World } from "../tape/Session.ts"
import recorded from "../tape/tape.json"

// Computed URLs: the package is fetched by `fetch.ts`, not installed, so the bundler must not look for it.
// (Built by hand: Vite rewrites `new URL(literal, import.meta.url)` and drops the trailing slash.)
const pkg = `${import.meta.url.slice(0, import.meta.url.indexOf("/pocketjs/"))}/pocketjs/vendor/package/`
const load = async (): Promise<Modules> => {
  const [ops, spec, wasm] = await Promise.all([
    import(/* @vite-ignore */ `${pkg}platforms/web/wasm-ops.js`),
    import(/* @vite-ignore */ `${pkg}contracts/spec/spec.ts`),
    fetch(`${pkg}platforms/web/pocketjs.wasm`).then((r) => {
      if (!r.ok) throw new Error("PocketJS is not fetched: run `node pocketjs/fetch.ts` in experiments/")
      return r.arrayBuffer()
    })
  ])
  return { wasm, spec, createWasmUiSync: ops.createWasmUiSync }
}

const canvas = document.querySelector<HTMLCanvasElement>("#screen")!
const status = document.querySelector<HTMLElement>("#status")!
const context = canvas.getContext("2d")!
const show = (world: World) => context.putImageData(new ImageData(new Uint8ClampedArray(world.pixels()), W, H), 0, 0)

const modules = await load()
const BTN = modules.spec.BTN as Record<string, number>
const keys: Record<string, number> = {
  ArrowLeft: BTN.LEFT!, ArrowRight: BTN.RIGHT!, ArrowUp: BTN.UP!, ArrowDown: BTN.DOWN!,
  w: BTN.RTRIGGER!, q: BTN.LTRIGGER!, s: BTN.SQUARE!, t: BTN.TRIANGLE!, x: BTN.CROSS!
}

/** Replay a tape in a fresh core; the hashes are in the format of tape/golden.json. */
const replay = (tape: Tape, draw: boolean): Array<string> => {
  const world = boot(modules)
  const mask = maskAt(tape)
  const hashes: Array<string> = []
  for (let f = 0; f < tape.frames; f++) {
    const frame = world.step(mask(f))
    hashes.push(`${frame.pixels.toString(16).padStart(8, "0")}:${frame.draw}`)
  }
  if (draw) show(world)
  return hashes
}

// ---- live ------------------------------------------------------------------
let world = boot(modules)
let held = 0
let frame = 0
let session: Array<[number, number]> = [[0, 0]]
let playing: { tape: Tape; mask: (f: number) => number } | undefined

canvas.addEventListener("keydown", (e) => {
  const bit = keys[e.key]
  if (bit === undefined) return
  e.preventDefault()
  held |= bit
})
canvas.addEventListener("keyup", (e) => {
  const bit = keys[e.key]
  if (bit !== undefined) held &= ~bit
})
canvas.addEventListener("blur", () => (held = 0))

const restart = () => {
  world = boot(modules)
  frame = 0
  session = [[0, 0]]
}
document.querySelector("#replay")!.addEventListener("click", () => {
  restart()
  playing = { tape: recorded as unknown as Tape, mask: maskAt(recorded as unknown as Tape) }
})
document.querySelector("#save")!.addEventListener("click", () => {
  const tape: Tape = { hz: 60, frames: frame, input: session }
  const a = document.createElement("a")
  a.href = URL.createObjectURL(new Blob([JSON.stringify(tape)], { type: "application/json" }))
  a.download = "tape.json"
  a.click()
})

// One step per animation frame: rAF only paces. The world's clock is the frame counter.
const loop = () => {
  if (playing && frame >= playing.tape.frames) playing = undefined
  const mask = playing ? playing.mask(frame) : held
  if (!playing && mask !== session.at(-1)![1]) session.push([frame, mask])
  const out = world.step(mask)
  show(world)
  const m = world.model
  status.textContent =
    `frame ${frame}${playing ? " (replaying tape.json)" : ""} · buttons 0x${mask.toString(16).padStart(4, "0")} · frame hash ${out.pixels.toString(16).padStart(8, "0")}\n` +
    `zoom ${m.zoom.toFixed(2)} (level ${Math.floor(m.zoom)}) · route ${m.route < 0 ? "all" : `R${m.route + 1}`} · ${m.theme} · selected ${m.selected.length} · core ops this frame ${out.calls}` +
    (out.maplibre.length ? `\nMapLibre would get: ${out.maplibre[0]!.slice(0, 110)}${out.maplibre.length > 1 ? ` (+${out.maplibre.length - 1})` : ""}` : "")
  frame++
  requestAnimationFrame(loop)
}

declare global {
  interface Window {
    __pocket: { replay(tape: Tape): Array<string>; userAgent: string }
  }
}
window.__pocket = { replay: (tape) => replay(tape, false), userAgent: navigator.userAgent }
if (!new URLSearchParams(location.search).has("headless")) requestAnimationFrame(loop)
else status.textContent = "headless: waiting for replay()"
