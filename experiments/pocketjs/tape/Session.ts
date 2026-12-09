/**
 * A map session written the way PocketJS writes an app: a fold over input.
 *
 *   model[n+1] = update(model[n], input[n])        pure, no clock, no promises
 *   pixels[n]  = PocketJS core(model[n])            fixed 1/60 s step per frame
 *
 * `input[n]` is one button mask (PocketJS's `BTN` bits). Everything the map
 * does follows from the tape of masks, so a session can be recorded, replayed
 * and forked, and compared frame by frame.
 *
 * The same messages also drive stagemap's MapLibre runtime through a
 * `Recorder`, so one tape yields two logs: PocketJS frame hashes, and the
 * MapLibre calls the web target would have made.
 */
import { Compile, Recorder, Runtime, Style, Theme } from "@stagemap/style"
import * as Effect from "effect/Effect"
import { selectedRoute, StopStatus, stops } from "../../../apps/demo/src/examples/staged/model.ts"
import * as Core from "../lib/core.ts"
import { center, data, layers, palettes, routeIds, variants } from "../target/demo.ts"
import { lower, type Plan } from "../target/Lower.ts"
import { build, type Scene } from "../target/Scene.ts"

export const W = 480
export const H = 272

// ---- the pure part ----------------------------------------------------------

export interface Model {
  readonly lng: number
  readonly lat: number
  readonly zoom: number
  /** Index into `routeIds`, or -1 for every route. */
  readonly route: number
  readonly theme: "light" | "dark"
  readonly selected: ReadonlyArray<string>
}

export const initial: Model = { lng: center[0], lat: center[1], zoom: 12, route: -1, theme: "light", selected: [] }

export type Msg =
  | { readonly _tag: "Pan"; readonly dx: number; readonly dy: number }
  | { readonly _tag: "Zoom"; readonly by: number }
  | { readonly _tag: "NextRoute" }
  | { readonly _tag: "ToggleTheme" }
  | { readonly _tag: "ToggleSelect"; readonly feature: string }

export interface Buttons {
  readonly LEFT: number
  readonly RIGHT: number
  readonly UP: number
  readonly DOWN: number
  readonly LTRIGGER: number
  readonly RTRIGGER: number
  readonly SQUARE: number
  readonly TRIANGLE: number
  readonly CROSS: number
}

/** Held buttons move the camera; pressed edges fire once. `hovered` is what the core picked last frame. */
export const messages = (BTN: Buttons, mask: number, previous: number, hovered: string | undefined): ReadonlyArray<Msg> => {
  const held = (b: number) => (mask & b) !== 0
  const pressed = (b: number) => (mask & b) !== 0 && (previous & b) === 0
  const out: Array<Msg> = []
  const dx = (held(BTN.RIGHT) ? 1 : 0) - (held(BTN.LEFT) ? 1 : 0)
  const dy = (held(BTN.DOWN) ? 1 : 0) - (held(BTN.UP) ? 1 : 0)
  if (dx || dy) out.push({ _tag: "Pan", dx, dy })
  const by = (held(BTN.RTRIGGER) ? 1 : 0) - (held(BTN.LTRIGGER) ? 1 : 0)
  if (by) out.push({ _tag: "Zoom", by })
  if (pressed(BTN.SQUARE)) out.push({ _tag: "NextRoute" })
  if (pressed(BTN.TRIANGLE)) out.push({ _tag: "ToggleTheme" })
  if (pressed(BTN.CROSS) && hovered) out.push({ _tag: "ToggleSelect", feature: hovered })
  return out
}

/** 2 screen pixels a frame, 1/60 of a zoom level a frame: in level units, so the same tape pans the same ground. */
export const update = (m: Model, msg: Msg): Model => {
  switch (msg._tag) {
    case "Pan": {
      const degreesPerPixel = 360 / (256 * 2 ** m.zoom)
      return { ...m, lng: m.lng + msg.dx * 2 * degreesPerPixel, lat: m.lat - msg.dy * 2 * degreesPerPixel * Math.cos((m.lat * Math.PI) / 180) }
    }
    case "Zoom":
      return { ...m, zoom: Math.min(15, Math.max(11, Math.round((m.zoom + msg.by / 60) * 60) / 60)) }
    case "NextRoute":
      return { ...m, route: m.route + 1 >= routeIds.length ? -1 : m.route + 1 }
    case "ToggleTheme":
      return { ...m, theme: m.theme === "light" ? "dark" : "light" }
    case "ToggleSelect":
      return { ...m, selected: m.selected.includes(msg.feature) ? m.selected.filter((f) => f !== msg.feature) : [...m.selected, msg.feature] }
  }
}

// ---- the tape ----------------------------------------------------------------

/** Sparse: the mask holds from one entry's frame until the next. PocketJS's `tape.ts --input "f:mask,…"` shape. */
export interface Tape {
  readonly hz: 60
  readonly frames: number
  readonly input: ReadonlyArray<readonly [frame: number, mask: number]>
}

export const maskAt = (tape: Tape): (frame: number) => number => {
  const dense = new Uint32Array(tape.frames)
  let i = 0
  let mask = 0
  for (let f = 0; f < tape.frames; f++) {
    while (i < tape.input.length && tape.input[i]![0] <= f) mask = tape.input[i++]![1]
    dense[f] = mask
  }
  return (frame) => dense[frame] ?? 0
}

/** A copy of `tape` whose input from `frame` on is replaced: a fork. */
export const fork = (tape: Tape, frame: number, input: ReadonlyArray<readonly [number, number]>, frames = tape.frames): Tape => ({
  hz: 60,
  frames,
  input: [...tape.input.filter(([f]) => f < frame), ...input]
})

// ---- the two targets ---------------------------------------------------------

export interface Frame {
  /** PocketJS's hash of the draw list. */
  readonly draw: string
  /** FNV-1a of the framebuffer, as PocketJS's sim host records it. */
  readonly pixels: number
  /** Core operations issued this frame. */
  readonly calls: number
  /** MapLibre calls the web target would have made this frame. */
  readonly maplibre: ReadonlyArray<string>
}

export interface Trace {
  readonly frames: ReadonlyArray<Frame>
  readonly final: Model
  readonly finalPixels: Uint8Array
}

const compiled = (theme: "light" | "dark") =>
  Compile.compile(Style.make(...layers), { transition: { duration: 0, delay: 0 } }).pipe(
    Effect.provideService(Theme.Theme, palettes[theme]),
    Effect.runSync
  )

export interface World {
  step(mask: number): Frame
  readonly model: Model
  pixels(): Uint8Array
}

/** A fresh PocketJS core and a fresh Recorder. `between` runs between frames, for the chaos replay. */
export const boot = (modules: Core.Modules, stopCount = 600): World => {
  const core = Core.make(modules, W, H)
  const features = data(stopCount)
  const BTN = core.spec.BTN as unknown as Buttons
  const plans = new Map<string, Plan>()
  const planFor = (level: number, theme: "light" | "dark") => {
    const key = `${level}/${theme}`
    let p = plans.get(key)
    if (!p) plans.set(key, p = lower(core.spec, layers, features, { level, center, palette: palettes[theme], width: W, height: H, variants }))
    return p
  }

  const recorder = Recorder.make(compiled("light").spec, initial.zoom)
  const live = Runtime.attach(recorder, compiled("light"))
  recorder.take()

  let model = initial
  let shown: Model | undefined
  let scene: Scene | undefined
  let hovered: string | undefined
  let previous = 0

  const id = (feature: string) => feature.slice(feature.indexOf("/") + 1)
  const statusOf = (feature: string) => model.selected.includes(feature) ? StopStatus.Selected : feature === hovered ? StopStatus.Hovered : StopStatus.Idle

  /** Bring both targets from `shown` to `model`: only what changed is sent. */
  const view = () => {
    const level = Math.floor(model.zoom)
    const state = { selectedRoute: model.route < 0 ? null : routeIds[model.route]! }
    if (!scene || scene.plan.level !== level) {
      // A new level: lower again and rebuild, then restore state and status on the new nodes.
      scene?.destroy()
      scene = build(core, planFor(level, model.theme))
      scene.setState(state)
      for (const f of model.selected) scene.setSelected(f, true)
    } else {
      if (shown!.theme !== model.theme) scene.setTheme(planFor(level, model.theme))
      if (shown!.route !== model.route) scene.setState(state)
      for (const f of model.selected) if (!shown!.selected.includes(f)) scene.setSelected(f, true)
      for (const f of shown!.selected) if (!model.selected.includes(f)) scene.setSelected(f, false)
    }
    if (!shown || shown.lng !== model.lng || shown.lat !== model.lat || shown.zoom !== model.zoom || scene.plan.level !== Math.floor(shown.zoom)) {
      scene.setCamera(model.lng, model.lat, model.zoom)
    }

    if (shown) {
      if (shown.theme !== model.theme) live.restyle(compiled(model.theme))
      if (shown.route !== model.route) live.setState(selectedRoute, state.selectedRoute)
      for (const f of new Set([...model.selected, ...shown.selected])) {
        if (model.selected.includes(f) !== shown.selected.includes(f)) live.setStatus(stops, id(f), statusOf(f))
      }
    }
    shown = model
  }

  return {
    get model() {
      return model
    },
    pixels: () => core.ui.render().slice(),
    step: (mask) => {
      for (const msg of messages(BTN, mask, previous, hovered)) model = update(model, msg)
      previous = mask
      view()
      core.ui.tick()
      const pixels = Core.fnv1a(core.ui.render())
      // The crosshair: whatever the core paints topmost at the screen centre is hovered from the next frame on.
      const under = scene!.pick(W / 2, H / 2)
      if (under !== hovered) {
        const was = hovered
        hovered = under
        scene!.setHovered(under)
        if (was && !model.selected.includes(was)) live.setStatus(stops, id(was), StopStatus.Idle)
        if (under && !model.selected.includes(under)) live.setStatus(stops, id(under), StopStatus.Hovered)
      }
      const calls = Object.values(core.takeCalls()).reduce((a, b) => a + b, 0)
      return { draw: core.ui.drawHash().toString(16), pixels, calls, maplibre: recorder.take().map(Recorder.format) }
    }
  }
}

export const run = async (modules: Core.Modules, tape: Tape, between?: (frame: number) => void | Promise<void>): Promise<Trace> => {
  const world = boot(modules)
  const mask = maskAt(tape)
  const frames: Array<Frame> = []
  for (let f = 0; f < tape.frames; f++) {
    frames.push(world.step(mask(f)))
    if (between) await between(f)
  }
  return { frames, final: world.model, finalPixels: world.pixels() }
}

/** The first frame where two traces differ, or -1. */
export const firstDivergence = (a: Trace, b: Trace): number => {
  const n = Math.min(a.frames.length, b.frames.length)
  for (let f = 0; f < n; f++) {
    const [x, y] = [a.frames[f]!, b.frames[f]!]
    if (x.pixels !== y.pixels || x.draw !== y.draw || x.maplibre.join("\n") !== y.maplibre.join("\n")) return f
  }
  return a.frames.length === b.frames.length ? -1 : n
}
