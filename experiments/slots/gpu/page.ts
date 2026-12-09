/**
 * The stop dots drawn twice on one WebGL2 canvas: by `gpu-tiers`' compiled
 * shader (every tier in GLSL) and by the slot shader (`../Shader.ts`: one
 * slot attribute, the palette in a texture). Same data, same camera, same
 * fragment shader; the page compares pixels and times frames and updates.
 *
 *   ?n=50000&zoom=13
 */
import type { Layer as L } from "@stagemap/style"
import { center, generate, routeIds } from "../../../apps/demo/src/data.ts"
import { palettes } from "../../../apps/demo/src/examples/palettes.ts"
import { selectedRoute, StopStatus } from "../../../apps/demo/src/examples/staged/model.ts"
import { compileCircle } from "../../gpu-tiers/Glsl.ts"
import * as Baseline from "../../gpu-tiers/Renderer.ts"
import { layers as demoLayers } from "../../pocketjs/target/demo.ts"
import * as Color from "../../../packages/style/src/internal/color.ts"
import * as Shader from "../Shader.ts"
import * as Slots from "../Slots.ts"

type Layer = L.Layer
const q = new URLSearchParams(location.search)
const n = Number(q.get("n") ?? 50_000)
const zoom = Number(q.get("zoom") ?? 13)
const canvas = document.getElementById("c") as HTMLCanvasElement
const gl = canvas.getContext("webgl2", { antialias: false, preserveDrawingBuffer: true, premultipliedAlpha: true })!
const W = canvas.width, H = canvas.height

const layers = demoLayers.filter((l): l is Layer => l.type !== "background")
const li = layers.findIndex((l) => l.id === "stop-dots")
const net = generate(n)
const ids = net.stops.map((s) => s.properties.id)

// one slot table for the whole style, the same one the cooked and pick tiles use
const t0 = performance.now()
const table = Slots.make(layers, { stops: net.stops as any, routes: net.routes as any })
const tableMs = performance.now() - t0
const slotCompiled = Shader.compile(table, li)
const slotColumns = Shader.toColumns(table, slotCompiled, net.stops, "id")
const slots = Shader.make(gl, table, slotCompiled, palettes.light)
slots.load(slotColumns)

const baseProgram = compileCircle(layers[li]!, { instanced: false })
const base = Baseline.make(gl, baseProgram, palettes.light)
const baseColumns = Baseline.toColumns(baseProgram, net.stops, "id")
base.load(baseColumns)
const baseVertexBytes = 4 * (2 + Object.keys(baseColumns.attributes).length) * 4
const baseUploads = { calls: 0, bytes: 0 }

const mercator = (lng: number, lat: number) => [(lng + 180) / 360, (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / 360] as const
const [cx, cy] = mercator(center[0], center[1])
const world = 512 * 2 ** zoom
const matrix = [world * 2 / W, 0, 0, 0, 0, -world * 2 / H, 0, 0, 0, 0, 1, 0, -cx * world * 2 / W, cy * world * 2 / H, 0, 1]

let paper = palettes.light.paper as string
const frame = (which: "base" | "slots") => {
  const [r, g, b] = Color.parse(paper)
  gl.viewport(0, 0, W, H)
  gl.clearColor(r / 255, g / 255, b / 255, 1)
  gl.clear(gl.COLOR_BUFFER_BIT)
  ;(which === "base" ? base : slots).draw(matrix, zoom, W, H, 1)
}
const read = () => {
  const px = new Uint8Array(W * H * 4)
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px)
  return px
}
const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4))

type Pose = { theme: "light" | "dark"; route: string | null; selected: Array<string>; hovered: Array<string> }
let statusSet: Array<string> = []
const apply = (pose: Pose) => {
  paper = palettes[pose.theme].paper
  base.setTheme(palettes[pose.theme])
  slots.setTheme(palettes[pose.theme])
  base.setState(selectedRoute.name, pose.route)
  slots.setState({ [selectedRoute.name]: pose.route })
  for (const id of statusSet) {
    base.setStatus(id, StopStatus.name, "Idle")
    slots.setStatus(id, "Idle")
  }
  statusSet = [...pose.selected, ...pose.hovered]
  for (const id of pose.selected) {
    base.setStatus(id, StopStatus.name, "Selected")
    slots.setStatus(id, "Selected")
  }
  for (const id of pose.hovered) {
    base.setStatus(id, StopStatus.name, "Hovered")
    slots.setStatus(id, "Hovered")
  }
}

/** Both renderers at one pose: pixels that differ, by how much, and how many each drew. */
const compare = (pose: Pose) => {
  apply(pose)
  frame("base")
  const a = read()
  frame("slots")
  const b = read()
  const [pr, pg, pb] = Color.parse(paper)
  let differ = 0, maxDelta = 0, drawnBase = 0, drawnSlots = 0, far = 0
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.max(Math.abs(a[i]! - b[i]!), Math.abs(a[i + 1]! - b[i + 1]!), Math.abs(a[i + 2]! - b[i + 2]!))
    if (d) differ++
    if (d > 2) far++
    if (d > maxDelta) maxDelta = d
    if (a[i] !== pr || a[i + 1] !== pg || a[i + 2] !== pb) drawnBase++
    if (b[i] !== pr || b[i + 1] !== pg || b[i + 2] !== pb) drawnSlots++
  }
  return { pose, pixels: W * H, drawnBase, drawnSlots, differ, differBy3OrMore: far, maxDelta }
}

const median = (xs: Array<number>) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)]!
const frames = (which: "base" | "slots", count: number) => {
  const out: Array<number> = []
  for (let i = 0; i < count; i++) {
    const t = performance.now()
    frame(which)
    sync()
    out.push(performance.now() - t)
  }
  return +median(out).toFixed(2)
}

/** An update and the frame that shows it, `count` times; median ms and what was uploaded. */
const update = (which: "base" | "slots", kind: "theme" | "route" | "status", count: number) => {
  const out: Array<number> = []
  const before = which === "slots" ? { ...slots.uploads } : { ...baseUploads }
  for (let i = 0; i < count; i++) {
    const t = performance.now()
    if (kind === "theme") {
      const p = palettes[i % 2 ? "light" : "dark"]
      paper = p.paper
      if (which === "base") {
        base.setTheme(p)
        baseUploads.calls += baseProgram.tokens.length
        baseUploads.bytes += baseProgram.tokens.length * 16
      } else slots.setTheme(p)
    } else if (kind === "route") {
      const r = i % 2 ? null : routeIds[i % routeIds.length]!
      if (which === "base") {
        base.setState(selectedRoute.name, r)
        const k = baseProgram.state.filter((s) => s.key === selectedRoute.name).length
        baseUploads.calls += k
        baseUploads.bytes += k * 4
      } else slots.setState({ [selectedRoute.name]: r })
    } else {
      const id = ids[(i * 7919) % ids.length]!
      if (which === "base") base.setStatus(id, StopStatus.name, i % 2 ? "Idle" : "Selected")
      else slots.setStatus(id, i % 2 ? "Idle" : "Selected")
      ;(which === "base" ? baseUploads : slots.uploads).calls++
      ;(which === "base" ? baseUploads : slots.uploads).bytes++
    }
    frame(which)
    sync()
    out.push(performance.now() - t)
  }
  const after = which === "slots" ? slots.uploads : baseUploads
  return { medianMs: +median(out).toFixed(2), callsPerUpdate: (after.calls - before.calls) / count, bytesPerUpdate: (after.bytes - before.bytes) / count }
}

const info = () => ({
  stops: n,
  zoom,
  slotTable: { slots: table.rows.length, classes: table.classes.length, stopSlots: new Set(slotColumns.slots).size, buildMs: +tableMs.toFixed(1), info: table.info.map((i) => ({ id: i.id, roles: i.roles, holes: i.holes.length })) },
  slotShader: { vertexShaderBytes: slotCompiled.vertex.length, attributes: ["a_pos:vec2 f32", "a_slot:u16", ...slotCompiled.holes.map((h) => `a_${h.name}:f32 (${Slots.print(h.node)})`)], vertexBytesPerFeature: slots.vertexBytesPerFeature, paletteTexture: `${slotCompiled.roles.length * slotCompiled.tags.length + 1} × ${table.rows.length} RGBA32F` },
  baseShader: { vertexShaderBytes: baseProgram.vertex.length, attributes: ["a_pos:vec2 f32", ...baseProgram.attributes.map((a) => `${a.name}:f32`)], vertexBytesPerFeature: baseVertexBytes, tokens: baseProgram.tokens.length, stateUniforms: baseProgram.state.length, tiers: baseProgram.tiers }
})

declare global {
  interface Window {
    __slots: { info: typeof info; compare: typeof compare; frames: typeof frames; update: typeof update; ids: Array<string>; routes: Array<string> }
  }
}
window.__slots = { info, compare, frames, update, ids, routes: routeIds }
