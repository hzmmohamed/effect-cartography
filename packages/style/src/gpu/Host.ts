/**
 * The runtime half of the gpu target: one MapLibre custom layer per gpu
 * layer, placed at its position in the style's layer order, and the
 * host-side state each one draws from. `Runtime.attach` routes to it:
 *
 * | `Live` call        | gpu layer                                                         |
 * |--------------------|-------------------------------------------------------------------|
 * | `setState`         | one float uniform per layer that reads the key                     |
 * | `setStatus`        | one texel                                                         |
 * | `setDataUnchecked` | columns built once (`Columns.build`, in a worker when given one),  |
 * |                    | one upload                                                        |
 * | `restyle`          | uniforms; a program rebuild only if the shader text changed;      |
 * |                    | a re-upload only if the attributes changed                         |
 *
 * With a column worker (`Worker.client`), a build is packed on the main
 * thread, built in the worker, and uploaded when it comes back; until then
 * the layer keeps drawing its previous columns. A build that a newer
 * `setData` or `restyle` replaced is dropped when it arrives. A layer whose
 * expressions can't cross (a `Source.derive` closure), a small source, or a
 * worker that fails, builds on the main thread instead, and `stats` says why.
 *
 * Mercator only. On a globe the layers draw nothing and warn once.
 * A lost WebGL context is not handled: the layers stay blank until reloaded.
 */
import * as Evaluate from "../Evaluate.ts"
import type { Palette } from "../Theme.ts"
import * as Columns from "./Columns.ts"
import { Dictionary, encode, rgba } from "./Encode.ts"
import type { Shaders } from "./Glsl.ts"
import type { RGBA } from "./Ir.ts"
import type { Lowered } from "./Lower.ts"
import * as Mirror from "./Mirror.ts"
import * as Renderer from "./Renderer.ts"
import * as Worker from "./Worker.ts"

export interface LayerPlan extends Lowered {
  /** The MapLibre layer this one is drawn below; `undefined`: on top. */
  readonly beforeId: string | undefined
  readonly instanced: boolean | "auto"
  readonly shaders: { readonly instanced: Shaders; readonly plain: Shaders }
}

/** The structural part of `maplibregl.Map` the custom layers need. */
export interface HostMap {
  addLayer(layer: CustomLayer, before?: string): unknown
  removeLayer(id: string): unknown
  moveLayer(id: string, before?: string): unknown
  getLayer(id: string): unknown
  triggerRepaint(): void
  getZoom(): number
  once(type: "styledata", listener: () => void): unknown
}

/** MapLibre's `CustomLayerInterface`, typed structurally. */
export interface CustomLayer {
  readonly id: string
  readonly type: "custom"
  readonly renderingMode: "2d"
  onAdd(map: unknown, gl: WebGL2RenderingContext): void
  onRemove(map: unknown, gl: WebGL2RenderingContext): void
  render(gl: WebGL2RenderingContext, options: RenderInput): void
}

export interface RenderInput {
  readonly defaultProjectionData: { readonly mainMatrix: ArrayLike<number> }
  readonly shaderData: { readonly variantName: string }
}

/** What picking reads from one gpu layer. */
export interface LayerView {
  readonly id: string
  readonly source: string
  readonly kind: "circle" | "line"
  /** Changes whenever the columns or the plan change: rebuild any index then. */
  readonly version: number
  readonly columns: Columns.Columns | undefined
  readonly rows: ReadonlyArray<Columns.Row>
  /**
   * How far from its centre (circle) or axis (line) a primitive covers, in
   * CSS pixels, at `zoom` with the current state and statuses; `undefined`
   * when it isn't drawn (hidden by `visibleWhen`, a filter or the zoom range).
   */
  extent(primitive: number, zoom: number): number | undefined
}

/** The last column build and upload of one layer, in ms. */
export interface Upload {
  readonly layer: string
  readonly features: number
  /** Where the per-feature work ran. */
  readonly where: "main" | "worker"
  /** Main-thread time for the columns: the whole build, or (worker) packing plus assembling the reply. */
  readonly buildMs: number
  /** Handing the columns to WebGL (main thread). */
  readonly uploadMs: number
  /** Worker builds: packing and posting, the build in the worker, ids and index on return. */
  readonly packMs?: number
  readonly workerMs?: number
  readonly assembleMs?: number
  /** Main-thread builds with a worker configured: why this one stayed. */
  readonly reason?: string
}

export interface Stats {
  /** Last upload per layer. */
  readonly uploads: ReadonlyArray<Upload>
  /** Program builds so far, per layer: a restyle that keeps the shader text adds none. */
  readonly programs: Readonly<Record<string, number>>
  /** Whether each layer draws instanced, once it has a context. */
  readonly instanced: Readonly<Record<string, boolean>>
}

export interface Host {
  setData(source: string, rows: ReadonlyArray<Columns.Row>): void
  setState(key: string, value: unknown): void
  setStatus(source: string, id: string | number, name: string, tag: string): void
  restyle(layers: ReadonlyArray<LayerPlan>, palette: Palette): void
  layers(): ReadonlyArray<LayerView>
  readonly stats: Stats
  /** Resolves once no column build is in flight (worker builds land and are uploaded first). */
  settled(): Promise<void>
  /** Column builds in flight in the worker. */
  readonly building: number
}

export interface Options {
  /** Build columns in this worker (`Worker.client`). Without it every build runs on the main thread. */
  readonly columns?: Worker.Client | undefined
  /** Sources smaller than this build on the main thread: a round trip costs more than the build. Default 2,000. */
  readonly workerMinFeatures?: number | undefined
}

interface Slot {
  plan: LayerPlan
  dict: Dictionary
  columns: Columns.Columns | undefined
  rows: ReadonlyArray<Columns.Row>
  state: Float32Array
  theme: Float32Array
  status: Uint8Array
  gl: WebGL2RenderingContext | undefined
  renderer: Renderer.Renderer | undefined
  dirty: boolean
  version: number
  /** Bumped by every build: a worker reply for an older one is dropped. */
  build: number
  readonly custom: CustomLayer
}

const sameAttributes = (a: LayerPlan, b: LayerPlan) =>
  a.attributes.length === b.attributes.length &&
  a.attributes.every((x, i) => x.ty === b.attributes[i]!.ty && sameNode(x.node, b.attributes[i]!.node)) &&
  sameNode(a.upload, b.upload) &&
  JSON.stringify(a.dictionary) === JSON.stringify(b.dictionary)

/** Structural equality on expression trees; closures compare by identity. */
const sameNode = (a: unknown, b: unknown): boolean => {
  if (a === b) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  return ka.length === kb.length &&
    ka.every((k) => sameNode((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
}

export const make = (
  map: HostMap,
  initial: ReadonlyArray<LayerPlan>,
  palette: Palette,
  initialState: Readonly<Record<string, unknown>>,
  options: Options = {}
): Host => {
  const state: Record<string, unknown> = { ...initialState }
  const rowsBySource = new Map<string, ReadonlyArray<Columns.Row>>()
  const statuses = new Map<string, Map<string | number, Record<string, string>>>() // source → id → name → tag
  const slots = new Map<string, Slot>()
  let order: ReadonlyArray<LayerPlan> = initial
  let currentPalette = palette
  const uploads = new Map<string, Upload>()
  const inFlight = new Set<Promise<void>>()
  const minFeatures = options.workerMinFeatures ?? 2_000
  const programs: Record<string, number> = {}
  const instanced: Record<string, boolean> = {}
  let warned = false

  const repaint = () => map.triggerRepaint()

  const fillTheme = (slot: Slot) => {
    slot.plan.theme.forEach((t, i) => {
      const c: RGBA = rgba(Evaluate.node(t.node, { palette: currentPalette }))
      slot.theme.set(c, i * 4)
    })
  }
  const fillState = (slot: Slot) => {
    slot.plan.state.forEach((s, i) => {
      slot.state[i] = encode(slot.dict, s.key in state ? state[s.key] : s.initial)
    })
  }
  const fillStatus = (slot: Slot) => {
    const cols = slot.columns
    const rows = Math.max(1, Math.ceil((cols?.features ?? 0) / 1024))
    slot.status = new Uint8Array(rows * 1024 * 4)
    const known = statuses.get(slot.plan.source)
    if (!cols || !known) return
    for (const [id, tags] of known) {
      const i = cols.index.get(id)
      if (i === undefined) continue
      slot.plan.status.forEach((s, c) => {
        const t = tags[s.name]
        if (t !== undefined) slot.status[i * 4 + c] = Math.max(0, s.tags.indexOf(t))
      })
    }
  }
  const buildHere = (slot: Slot, reason?: string) => {
    const t0 = performance.now()
    slot.columns = Columns.build(slot.plan, slot.dict, slot.rows)
    fillStatus(slot)
    slot.dirty = true
    slot.version++
    uploads.set(slot.plan.id, {
      layer: slot.plan.id,
      features: slot.columns.features,
      where: "main",
      buildMs: performance.now() - t0,
      uploadMs: 0,
      ...(reason ? { reason } : {})
    })
  }
  /** Columns for the slot's rows: in the worker when there is one and the plan can go; else here, now. */
  const build = (slot: Slot) => {
    const ticket = ++slot.build
    const worker = options.columns
    if (!worker) return buildHere(slot)
    if (slot.rows.length < minFeatures) return buildHere(slot, `under ${minFeatures.toLocaleString()} features`)
    const wire = Worker.toWire(slot.plan)
    if ("reason" in wire) return buildHere(slot, wire.reason)
    const id = slot.plan.id
    const job: Promise<void> = worker.build(wire.plan, slot.dict, slot.rows).then(
      (built) => {
        if (slot.build !== ticket || slots.get(id) !== slot) return // replaced meanwhile
        slot.columns = built.columns
        slot.dict = built.dictionary
        fillState(slot) // state strings re-encoded with the dictionary the attributes used
        fillStatus(slot)
        slot.dirty = true
        slot.version++
        const t = built.timing
        uploads.set(id, {
          layer: id,
          features: built.columns.features,
          where: "worker",
          buildMs: t.packMs + t.assembleMs,
          uploadMs: 0,
          packMs: t.packMs,
          workerMs: t.workerMs,
          assembleMs: t.assembleMs
        })
        repaint() // uploaded by the next frame, a task of its own
      },
      (e) => {
        if (slot.build !== ticket || slots.get(id) !== slot) return
        console.warn(`stagemap: building ${id}'s columns on the main thread: ${String(e)}`)
        buildHere(slot, String(e instanceof Error ? e.message : e))
        upload(slot)
        repaint()
      }
    ).finally(() => void inFlight.delete(job))
    inFlight.add(job)
  }

  /** Create the program for the slot's current plan on its context (again, if the shader text changed). */
  const program = (slot: Slot) => {
    const gl = slot.gl!
    const inst = Renderer.resolveInstanced(gl, slot.plan.instanced)
    const shaders = inst ? slot.plan.shaders.instanced : slot.plan.shaders.plain
    if (slot.renderer && slot.renderer.vertex === shaders.vertex && slot.renderer.instanced === inst) return
    slot.renderer?.dispose()
    slot.renderer = Renderer.make(gl, {
      kind: slot.plan.kind,
      shaders,
      instanced: inst,
      attributes: slot.plan.attributes.map((a) => ({ name: a.name, size: a.ty === "color" ? 4 : 1 })),
      state: slot.plan.state.length,
      theme: slot.plan.theme.length,
      statuses: slot.plan.status.length
    })
    programs[slot.plan.id] = (programs[slot.plan.id] ?? 0) + 1
    instanced[slot.plan.id] = inst
    slot.dirty = true
  }

  const upload = (slot: Slot) => {
    if (!slot.renderer || !slot.columns || !slot.dirty) return
    const t0 = performance.now()
    slot.renderer.upload(slot.columns, slot.status)
    slot.dirty = false
    const u = uploads.get(slot.plan.id)
    if (u) uploads.set(slot.plan.id, { ...u, uploadMs: performance.now() - t0 })
  }

  const slotFor = (plan: LayerPlan): Slot => {
    const slot: Slot = {
      plan,
      dict: new Dictionary(plan.dictionary),
      columns: undefined,
      rows: rowsBySource.get(plan.source) ?? [],
      state: new Float32Array(plan.state.length),
      theme: new Float32Array(plan.theme.length * 4),
      status: new Uint8Array(1024 * 4),
      gl: undefined,
      renderer: undefined,
      dirty: false,
      version: 0,
      build: 0,
      custom: {
        id: plan.id,
        type: "custom",
        renderingMode: "2d",
        onAdd: (_map, gl) => {
          slot.gl = gl
          program(slot)
          upload(slot)
        },
        onRemove: () => {
          slot.renderer?.dispose()
          slot.renderer = undefined
          slot.gl = undefined
        },
        render: (gl, args) => {
          if (args.shaderData.variantName !== "mercator") {
            if (!warned) console.warn("stagemap gpu layers draw on the mercator projection only; skipping on", args.shaderData.variantName)
            warned = true
            return
          }
          const zoom = map.getZoom()
          if ((slot.plan.minzoom !== undefined && zoom < slot.plan.minzoom) || (slot.plan.maxzoom !== undefined && zoom >= slot.plan.maxzoom)) return
          slot.gl = gl
          program(slot)
          upload(slot)
          const canvas = gl.canvas as HTMLCanvasElement
          const width = canvas.clientWidth || canvas.width
          const height = canvas.clientHeight || canvas.height
          slot.renderer!.draw(
            { matrix: args.defaultProjectionData.mainMatrix, zoom, width, height, pixelRatio: canvas.width / width },
            slot.state,
            slot.theme
          )
        }
      }
    }
    fillState(slot)
    fillTheme(slot)
    if (slot.rows.length) build(slot)
    return slot
  }

  /** Add (or move) every custom layer to its place. Retried until MapLibre has loaded the style. */
  const place = () => {
    try {
      for (const plan of order) {
        const slot = slots.get(plan.id)!
        const before = plan.beforeId && map.getLayer(plan.beforeId) ? plan.beforeId : undefined
        if (map.getLayer(plan.id)) map.moveLayer(plan.id, before)
        else map.addLayer(slot.custom, before)
      }
      repaint()
    } catch (e) {
      if (!/not done loading/i.test(String(e))) throw e
      map.once("styledata", place)
    }
  }

  for (const plan of initial) slots.set(plan.id, slotFor(plan))
  place()

  const views = (): ReadonlyArray<LayerView> =>
    order.map((plan) => {
      const slot = slots.get(plan.id)!
      return {
        id: plan.id,
        source: plan.source,
        kind: plan.kind,
        version: slot.version,
        columns: slot.columns,
        rows: slot.columns?.rows ?? [],
        extent: (primitive, zoom) => extent(slot, primitive, zoom)
      }
    })

  const extent = (slot: Slot, primitive: number, zoom: number): number | undefined => {
    const cols = slot.columns
    if (!cols) return undefined
    const p = slot.plan
    if ((p.minzoom !== undefined && zoom < p.minzoom) || (p.maxzoom !== undefined && zoom >= p.maxzoom)) return undefined
    const f = cols.featureOf[primitive]!
    const env: Mirror.Env = {
      zoom,
      attr: (s) => {
        const a = cols.attrs[s]!
        return p.attributes[s]!.ty === "color" ? [a[f * 4]!, a[f * 4 + 1]!, a[f * 4 + 2]!, a[f * 4 + 3]!] : a[f]!
      },
      state: (s) => slot.state[s]!,
      theme: (s) => [slot.theme[s * 4]!, slot.theme[s * 4 + 1]!, slot.theme[s * 4 + 2]!, slot.theme[s * 4 + 3]!],
      status: (c) => slot.status[f * 4 + c]!
    }
    if (!Mirror.run(p.visible, env)) return undefined
    if (p.kind === "circle") {
      return (Mirror.run(p.props["circle-radius"]!, env) as number) + (Mirror.run(p.props["circle-stroke-width"]!, env) as number)
    }
    const w = Mirror.run(p.props["line-width"]!, env) as number
    return w > 0 ? w / 2 : undefined
  }

  return {
    setData(source, rows) {
      rowsBySource.set(source, rows)
      for (const slot of slots.values()) {
        if (slot.plan.source !== source) continue
        slot.rows = rows
        build(slot)
        upload(slot)
      }
      repaint()
    },
    setState(key, value) {
      let hit = false
      for (const slot of slots.values()) {
        slot.plan.state.forEach((s, i) => {
          if (s.key !== key) return
          slot.state[i] = encode(slot.dict, value)
          hit = true
        })
      }
      state[key] = value
      if (hit) repaint()
    },
    setStatus(source, id, name, tag) {
      const known = statuses.get(source) ?? new Map<string | number, Record<string, string>>()
      statuses.set(source, known)
      known.set(id, { ...known.get(id), [name]: tag })
      let hit = false
      for (const slot of slots.values()) {
        if (slot.plan.source !== source) continue
        const c = slot.plan.status.findIndex((s) => s.name === name)
        const i = slot.columns?.index.get(id)
        if (c < 0 || i === undefined) continue
        slot.status[i * 4 + c] = Math.max(0, slot.plan.status[c]!.tags.indexOf(tag))
        slot.renderer?.writeStatus(i, slot.status.subarray(i * 4, i * 4 + 4))
        hit = true
      }
      if (hit) repaint()
    },
    restyle(next, palette) {
      currentPalette = palette
      const ids = new Set(next.map((p) => p.id))
      for (const [id] of slots) {
        if (ids.has(id)) continue
        if (map.getLayer(id)) map.removeLayer(id)
        slots.delete(id)
      }
      for (const plan of next) {
        const slot = slots.get(plan.id)
        if (!slot) {
          slots.set(plan.id, slotFor(plan))
          continue
        }
        const prev = slot.plan
        slot.plan = plan
        if (prev.state.length !== plan.state.length) slot.state = new Float32Array(plan.state.length)
        if (prev.theme.length !== plan.theme.length) slot.theme = new Float32Array(plan.theme.length * 4)
        if (!sameAttributes(prev, plan) || prev.kind !== plan.kind) {
          slot.dict = new Dictionary(plan.dictionary)
          if (slot.rows.length) build(slot)
        }
        fillState(slot)
        fillTheme(slot)
        if (slot.gl) {
          program(slot) // a no-op unless the shader text (or instancing) changed
          upload(slot)
        }
      }
      order = next
      place()
    },
    layers: views,
    get stats() {
      return { uploads: [...uploads.values()], programs: { ...programs }, instanced: { ...instanced } }
    },
    get building() {
      return inFlight.size
    },
    settled: async () => {
      while (inFlight.size) await Promise.allSettled([...inFlight])
    }
  }
}
