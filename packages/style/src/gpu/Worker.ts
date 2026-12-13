/**
 * Column builds in a Web Worker: the per-feature closures (`Closure.ts`) and
 * the geometry pass of `Columns.build` run off the main thread, and the typed
 * arrays come back as transferables, ready for `Renderer.upload`.
 *
 * ```ts
 * // columns.worker.ts: import the modules that register your named derivations, then serve
 * import "./model.ts"
 * import { Gpu } from "@stagemap/style"
 * Gpu.Worker.serve(self)
 *
 * // the page
 * const columns = Gpu.Worker.client(new Worker(new URL("./columns.worker.ts", import.meta.url), { type: "module" }))
 * const live = Runtime.attach(map, compiled, { columns })
 * ```
 *
 * **The protocol.** One request per layer build: the layer's column plan
 * with its expressions as data (`PlanNode`, the same closure-free form the
 * Split plans use), the dictionary as it is at that moment, and the features
 * *packed*: geometry as one `Float64Array` of coordinates with a type and a
 * start per feature, and each field the plan reads as one column (numbers as
 * a `Float64Array`, strings as one concatenated string with end offsets,
 * anything else as a plain array). Packing is a few milliseconds of main
 * thread at 200k features, run in slices of about 8 ms so no task is long;
 * posting the features as objects would be a
 * structured clone of every one of them, which costs about as much as
 * building the columns (`docs/ideas.md`). The worker unpacks into rows and
 * runs the very same `Columns.buildIndexed`, so its output is the main-thread
 * build, byte for byte (tested). The reply carries the typed arrays
 * (transferred, not copied), which rows were kept by the upload filter, and
 * the dictionary with the data's strings added; the host adds `ids`, `index`
 * and `rows` from its own copy of the features.
 *
 * **Derivations travel by name.** A `Derived` node made by
 * `Derivation.named` goes over as its registry key, and the worker runs the
 * registered function (so the worker's entry must import the module that
 * defines it, as for the Split tile worker). Its input Schema says which
 * fields to pack. A `Source.derive` closure can't cross: such a layer is
 * built on the main thread, and the host's stats say why (`toWire`).
 */
import * as Derivation from "../Derivation.ts"
import type { Node } from "../internal/node.ts"
import type { PlanNode } from "../Split.ts"
import * as Columns from "./Columns.ts"
import { Dictionary } from "./Encode.ts"
import type { Ty } from "./Ir.ts"

// ── the wire format ──────────────────────────────────────────────────────────

/** A `ColumnPlan` with its expressions as data. */
export interface WirePlan {
  readonly kind: "circle" | "line"
  readonly idField: string
  readonly upload: PlanNode | undefined
  readonly attributes: ReadonlyArray<{ readonly name: string; readonly ty: Ty; readonly node: PlanNode; readonly label: string }>
  /** The property fields the expressions read (and the id field): the ones to pack. */
  readonly fields: ReadonlyArray<string>
}

/**
 * One property, for every feature. `missing`: 0 present, 1 `null`, 2 absent
 * (or `undefined`); the value slot of a missing entry is unused.
 */
export type FieldColumn =
  | { readonly kind: "num"; readonly data: Float64Array; readonly missing: Uint8Array | undefined }
  | { readonly kind: "str"; readonly text: string; readonly ends: Uint32Array; readonly missing: Uint8Array | undefined }
  | { readonly kind: "any"; readonly values: ReadonlyArray<unknown> }

/** Geometry type codes in `Packed.types`. Anything else is drawn by neither kind and keeps no coordinates. */
export const POINT = 1
export const LINE = 2

export interface Packed {
  readonly n: number
  /** Per feature: `POINT`, `LINE` or 0. */
  readonly types: Uint8Array
  /** Per feature, its first coordinate pair in `coords`; `starts[n]` is the total. */
  readonly starts: Uint32Array
  /** x, y pairs. */
  readonly coords: Float64Array
  readonly fields: Readonly<Record<string, FieldColumn>>
}

export interface Request {
  readonly id: number
  readonly plan: WirePlan
  readonly dictionary: ReadonlyArray<readonly [string, number]>
  readonly packed: Packed
}

/** `Columns` without the parts the host fills from its own rows (`ids`, `index`, `rows`). */
export interface WireColumns {
  readonly features: number
  readonly count: number
  readonly origin: readonly [number, number]
  readonly vertex: ReadonlyArray<readonly [name: string, size: number, data: Float32Array]>
  readonly attrs: ReadonlyArray<Float32Array>
  readonly points: Float64Array
  readonly featureOf: Uint32Array
  /** Input rows kept by the upload filter, in feature-index order. */
  readonly kept: Uint32Array
  /** The dictionary after encoding the data's strings. */
  readonly dictionary: ReadonlyArray<readonly [string, number]>
}

export type Response =
  | { readonly id: number; readonly ok: true; readonly columns: WireColumns; readonly workerMs: number }
  | { readonly id: number; readonly ok: false; readonly error: string }

// ── main thread: can this plan go, and what to send ──────────────────────────

const fieldsOfInput = (def: Derivation.Definition<unknown, unknown>): ReadonlyArray<string> | undefined => {
  const fields = (def.input as unknown as { readonly fields?: unknown }).fields
  return fields && typeof fields === "object" ? Object.keys(fields) : undefined
}

/**
 * The plan as data, or why it can't leave this thread: a derived field with
 * no name (a host closure), or a named one whose input isn't a `Schema.Struct`
 * (so the fields it reads aren't known).
 */
export const toWire = (plan: Columns.ColumnPlan): { readonly plan: WirePlan } | { readonly reason: string } => {
  const fields = new Set<string>([plan.idField])
  const wire = (n: Node): PlanNode => {
    switch (n._tag) {
      case "Lit":
        if (typeof n.value === "function") throw new Error("a literal holds a function")
        return { _tag: "Lit", value: n.value }
      case "Get":
        fields.add(n.field)
        return { _tag: "Get", source: n.source, field: n.field }
      case "Derived": {
        if (!n.name) {
          throw new Error(
            `derived field "${n.source}.${n.field}" is a host closure (Source.derive); define it with Derivation.named to build in a worker`
          )
        }
        const def = Derivation.lookup(n.name)
        const input = def && fieldsOfInput(def)
        if (!input) throw new Error(`derivation "${n.name}" has no Schema.Struct input, so the fields it reads are unknown`)
        for (const f of input) fields.add(f)
        return { _tag: "Derived", source: n.source, field: n.field, name: n.name }
      }
      case "Call":
        return { _tag: "Call", op: n.op, args: n.args.map(wire) }
      case "Curve":
        return { _tag: "Curve", kind: n.kind, input: wire(n.input), base: n.base && wire(n.base), stops: n.stops.map(([z, o]) => [z, wire(o)] as const) }
      case "Match":
        return { _tag: "Match", input: wire(n.input), cases: n.cases.map(([k, o]) => [k, wire(o)] as const), fallback: wire(n.fallback) }
      case "Case":
        return { _tag: "Case", branches: n.branches.map(([c, o]) => [wire(c), wire(o)] as const), fallback: wire(n.fallback) }
      default:
        throw new Error(`${n._tag} is not a feature-tier node`)
    }
  }
  try {
    const attributes = plan.attributes.map((a) => ({ name: a.name, ty: a.ty, node: wire(a.node), label: a.label }))
    const upload = plan.upload && wire(plan.upload)
    return { plan: { kind: plan.kind, idField: plan.idField, upload, attributes, fields: [...fields].sort() } }
  } catch (e) {
    return { reason: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * The long loops below are generators that pause every `STRIDE` features, so
 * the same code runs straight through (`drain`, in the worker and in tests)
 * or in slices on the main thread (`slices`: hands the thread back whenever a
 * slice has run for `budgetMs`), so packing 200k features is several short
 * tasks instead of one long one.
 */
type Steps<A> = Generator<void, A, void>
const STRIDE = 2048

/** Run a step generator to the end, now. */
export const drain = <A>(g: Steps<A>): A => {
  for (;;) {
    const r = g.next()
    if (r.done) return r.value
  }
}

/** The next macrotask, without `setTimeout`'s 4 ms clamp. */
const nextTask = (): Promise<void> =>
  typeof MessageChannel === "function"
    ? new Promise((resolve) => {
      const c = new MessageChannel()
      c.port1.onmessage = () => {
        c.port1.close()
        resolve()
      }
      c.port2.postMessage(null)
    })
    : new Promise((resolve) => setTimeout(resolve, 0))

/** Run a step generator in slices of about `budgetMs`, yielding the thread between them; also says how long it ran. */
export const slices = async <A>(g: Steps<A>, budgetMs = 8): Promise<{ readonly value: A; readonly busyMs: number }> => {
  let busyMs = 0
  for (;;) {
    const t0 = performance.now()
    for (;;) {
      const r = g.next()
      if (r.done) return { value: r.value, busyMs: busyMs + performance.now() - t0 }
      if (performance.now() - t0 >= budgetMs) break
    }
    busyMs += performance.now() - t0
    await nextTask()
  }
}

function* packField(rows: ReadonlyArray<Columns.Row>, field: string): Steps<FieldColumn> {
  const n = rows.length
  let nums = true
  let strs = true
  let gaps = false
  for (let i = 0; i < n; i++) {
    const v = (rows[i]!.properties as Record<string, unknown>)[field]
    if (v === null || v === undefined) gaps = true
    else if (typeof v === "number") strs = false
    else if (typeof v === "string") nums = false
    else nums = strs = false
    if (!nums && !strs) break
    if (i % STRIDE === STRIDE - 1) yield
  }
  const missing = gaps ? new Uint8Array(n) : undefined
  const gap = (i: number, v: unknown) => {
    if (v === null) missing![i] = 1
    else if (v === undefined) missing![i] = 2
  }
  if (nums) {
    const data = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      const v = (rows[i]!.properties as Record<string, unknown>)[field]
      if (typeof v === "number") data[i] = v
      else gap(i, v)
      if (i % STRIDE === STRIDE - 1) yield
    }
    return { kind: "num", data, missing }
  }
  if (strs) {
    const parts = new Array<string>(n)
    const ends = new Uint32Array(n)
    let at = 0
    for (let i = 0; i < n; i++) {
      const v = (rows[i]!.properties as Record<string, unknown>)[field]
      if (typeof v === "string") {
        parts[i] = v
        at += v.length
      } else {
        parts[i] = ""
        gap(i, v)
      }
      ends[i] = at
      if (i % STRIDE === STRIDE - 1) yield
    }
    yield
    return { kind: "str", text: parts.join(""), ends, missing }
  }
  const values = new Array<unknown>(n)
  for (let i = 0; i < n; i++) {
    values[i] = (rows[i]!.properties as Record<string, unknown>)[field]
    if (i % STRIDE === STRIDE - 1) yield
  }
  return { kind: "any", values }
}

/** `pack`, as steps. */
export function* packSteps(fields: ReadonlyArray<string>, rows: ReadonlyArray<Columns.Row>): Steps<Packed> {
  const n = rows.length
  const types = new Uint8Array(n)
  const starts = new Uint32Array(n + 1)
  let pairs = 0
  for (let i = 0; i < n; i++) {
    starts[i] = pairs
    const g = rows[i]!.geometry
    if (g.type === "Point") {
      types[i] = POINT
      pairs += 1
    } else if (g.type === "LineString") {
      types[i] = LINE
      pairs += g.coordinates.length
    }
    if (i % STRIDE === STRIDE - 1) yield
  }
  starts[n] = pairs
  const coords = new Float64Array(pairs * 2)
  for (let i = 0; i < n; i++) {
    const g = rows[i]!.geometry
    let k = starts[i]! * 2
    if (g.type === "Point") {
      coords[k] = g.coordinates[0]
      coords[k + 1] = g.coordinates[1]
    } else if (g.type === "LineString") {
      for (const c of g.coordinates) {
        coords[k++] = c[0]
        coords[k++] = c[1]
      }
    }
    if (i % STRIDE === STRIDE - 1) yield
  }
  const packed: Record<string, FieldColumn> = {}
  for (const f of fields) packed[f] = yield* packField(rows, f)
  return { n, types, starts, coords, fields: packed }
}

/** Features → typed columns of what the plan reads, ready to transfer. */
export const pack = (fields: ReadonlyArray<string>, rows: ReadonlyArray<Columns.Row>): Packed => drain(packSteps(fields, rows))

/** The buffers of a message, each once (transferring one buffer twice throws). */
export const transferables = (xs: ReadonlyArray<ArrayBufferView | undefined>): Array<ArrayBuffer> => [
  ...new Set(xs.filter((x): x is ArrayBufferView => x !== undefined).map((x) => x.buffer as ArrayBuffer))
]

const packedBuffers = (p: Packed) =>
  transferables([
    p.types,
    p.starts,
    p.coords,
    ...Object.values(p.fields).flatMap((f): Array<ArrayBufferView | undefined> =>
      f.kind === "num" ? [f.data, f.missing] : f.kind === "str" ? [f.ends, f.missing] : []
    )
  ])

// ── the worker side ──────────────────────────────────────────────────────────

/** Packed columns → rows, the shape `Columns.build` reads. */
export const unpack = (p: Packed): Array<Columns.Row> => {
  const names = Object.keys(p.fields)
  const cols = names.map((k) => p.fields[k]!)
  const rows = new Array<Columns.Row>(p.n)
  for (let i = 0; i < p.n; i++) {
    const properties: Record<string, unknown> = {}
    for (let f = 0; f < cols.length; f++) {
      const c = cols[f]!
      if (c.kind === "any") {
        if (i in c.values) properties[names[f]!] = c.values[i]
        continue
      }
      const m = c.missing?.[i] ?? 0
      if (m === 1) properties[names[f]!] = null
      else if (m === 0) properties[names[f]!] = c.kind === "num" ? c.data[i]! : c.text.slice(i ? c.ends[i - 1]! : 0, c.ends[i]!)
    }
    const s = p.starts[i]! * 2
    const t = p.types[i]!
    let geometry: Columns.Row["geometry"]
    if (t === POINT) geometry = { type: "Point", coordinates: [p.coords[s]!, p.coords[s + 1]!] }
    else if (t === LINE) {
      const coordinates: Array<readonly [number, number]> = []
      for (let k = s; k < p.starts[i + 1]! * 2; k += 2) coordinates.push([p.coords[k]!, p.coords[k + 1]!])
      geometry = { type: "LineString", coordinates }
    } else geometry = { type: "Polygon", coordinates: [] } // drawn by neither kind; still a feature
    rows[i] = { geometry, properties }
  }
  return rows
}

/** A `WirePlan` back to a `ColumnPlan`, named derivations resolved from this thread's registry. */
export const fromWire = (plan: WirePlan): Columns.ColumnPlan => {
  const node = (n: PlanNode): Node => {
    switch (n._tag) {
      case "Lit":
      case "Get":
        return n
      case "Derived": {
        const def = Derivation.lookup(n.name)
        if (!def) {
          throw new Derivation.DerivationError({
            name: n.name,
            message: `no derivation named "${n.name}" is registered in the column worker; import the module that defines it in the worker's entry`
          })
        }
        return { _tag: "Derived", source: n.source, field: n.field, name: n.name, fn: def.fn as (p: unknown) => unknown }
      }
      case "Call":
        return { _tag: "Call", op: n.op, args: n.args.map(node) }
      case "Curve":
        return { _tag: "Curve", kind: n.kind, input: node(n.input), base: n.base && node(n.base), stops: n.stops.map(([z, o]) => [z, node(o)] as const) }
      case "Match":
        return { _tag: "Match", input: node(n.input), cases: n.cases.map(([k, o]) => [k, node(o)] as const), fallback: node(n.fallback) }
      case "Case":
        return { _tag: "Case", branches: n.branches.map(([c, o]) => [node(c), node(o)] as const), fallback: node(n.fallback) }
    }
  }
  return {
    kind: plan.kind,
    idField: plan.idField,
    upload: plan.upload && node(plan.upload),
    attributes: plan.attributes.map((a) => ({ name: a.name, ty: a.ty, node: node(a.node), label: a.label }))
  }
}

/** What the worker does with one request (exported for tests: no worker needed). */
export const handle = (req: Request): { readonly response: Response; readonly transfer: Array<ArrayBuffer> } => {
  const t0 = performance.now()
  try {
    const dict = new Dictionary(req.dictionary)
    const { columns: c, kept } = Columns.buildIndexed(fromWire(req.plan), dict, unpack(req.packed))
    const vertex = [...c.vertex].map(([name, v]) => [name, v.size, v.data] as const)
    const columns: WireColumns = {
      features: c.features,
      count: c.count,
      origin: c.origin,
      vertex,
      attrs: c.attrs,
      points: c.points,
      featureOf: c.featureOf,
      kept,
      dictionary: [...dict.codes]
    }
    const transfer = transferables([...vertex.map((v) => v[2]), ...c.attrs, c.points, c.featureOf, kept])
    return { response: { id: req.id, ok: true, columns, workerMs: performance.now() - t0 }, transfer }
  } catch (e) {
    return { response: { id: req.id, ok: false, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) }, transfer: [] }
  }
}

/** The structural part of a worker's global scope that `serve` needs. */
export interface Scope {
  addEventListener(type: "message", listener: (e: { readonly data: unknown }) => void): void
  postMessage(message: unknown, transfer: Array<Transferable>): void
}

/** Run in a worker: answer every request with its columns. */
export const serve = (scope: Scope): void => {
  scope.addEventListener("message", (e) => {
    const { response, transfer } = handle(e.data as Request)
    scope.postMessage(response, transfer)
  })
}

// ── the main-thread client ───────────────────────────────────────────────────

/** The structural part of a `Worker` the client needs. */
export interface WorkerLike {
  postMessage(message: unknown, transfer: Array<Transferable>): void
  addEventListener(type: "message", listener: (e: { readonly data: unknown }) => void): void
  addEventListener(type: "error", listener: (e: unknown) => void): void
  terminate(): void
}

export interface Built {
  readonly columns: Columns.Columns
  /** The dictionary the attributes were encoded with: the host's from now on. */
  readonly dictionary: Dictionary
  /** Main thread: packing and posting; worker: unpacking and building; main thread: ids, index and rows. */
  readonly timing: { readonly packMs: number; readonly workerMs: number; readonly assembleMs: number; readonly wallMs: number }
}

export interface Client {
  /** Pack, post, and resolve with the columns. Rejects if the worker fails (the host then builds on the main thread). */
  build(plan: WirePlan, dict: Dictionary, rows: ReadonlyArray<Columns.Row>): Promise<Built>
  terminate(): void
}

/** The host's side of a worker started with `serve`. */
export const client = (worker: WorkerLike): Client => {
  let next = 0
  const waiting = new Map<number, (r: Response) => void>()
  worker.addEventListener("message", (e) => {
    const r = e.data as Response
    waiting.get(r.id)?.(r)
    waiting.delete(r.id)
  })
  worker.addEventListener("error", (e) => {
    const error = `column worker failed: ${String((e as { message?: unknown }).message ?? e)}`
    for (const [id, done] of waiting) done({ id, ok: false, error })
    waiting.clear()
  })
  return {
    build: (plan, dict, rows) => {
      const t0 = performance.now()
      const id = next++
      const reply = new Promise<Response>((resolve) => waiting.set(id, resolve))
      const dictionary = [...dict.codes] // as of this call: the build a main-thread build here would have made
      return slices(packSteps(plan.fields, rows)).then(async ({ value: packed, busyMs }) => {
        const t1 = performance.now()
        const req: Request = { id, plan, dictionary, packed }
        worker.postMessage(req, packedBuffers(packed))
        const packMs = busyMs + performance.now() - t1
        const r = await reply
        if (!r.ok) throw new Error(r.error)
        const { value: columns, busyMs: assembleMs } = await slices(assembleSteps(r.columns, plan.idField, rows))
        return {
          columns,
          dictionary: new Dictionary(r.columns.dictionary),
          timing: { packMs, workerMs: r.workerMs, assembleMs, wallMs: performance.now() - t0 }
        }
      })
    },
    terminate: () => worker.terminate()
  }
}

/** The worker's arrays plus `ids`, `index` and `rows` from the host's features. */
export const assemble = (w: WireColumns, idField: string, rows: ReadonlyArray<Columns.Row>): Columns.Columns =>
  drain(assembleSteps(w, idField, rows))

/** `assemble`, as steps. */
export function* assembleSteps(w: WireColumns, idField: string, rows: ReadonlyArray<Columns.Row>): Steps<Columns.Columns> {
  const kept = new Array<Columns.Row>(w.features)
  const ids = new Array<string | number>(w.features)
  const index = new Map<string | number, number>()
  for (let i = 0; i < w.features; i++) {
    const r = rows[w.kept[i]!]!
    kept[i] = r
    const id = (r.properties as Record<string, unknown>)[idField] as string | number
    ids[i] = id
    index.set(id, i)
    if (i % STRIDE === STRIDE - 1) yield
  }
  return {
    features: w.features,
    count: w.count,
    origin: w.origin,
    vertex: new Map(w.vertex.map(([name, size, data]) => [name, { size, data }])),
    attrs: w.attrs,
    points: w.points,
    featureOf: w.featureOf,
    ids,
    index,
    rows: kept
  }
}
