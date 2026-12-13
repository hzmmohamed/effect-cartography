/**
 * COGP columns → the GPU target's columns (`Gpu.Columns.Columns`), without
 * building a row object per feature.
 *
 * `Gpu.Columns.build` takes rows (GeoJSON-like features), runs each
 * feature-tier attribute once per feature as a compiled closure, and copies
 * positions out of each geometry. A `CogpBatch` is already columnar: typed
 * arrays per attribute (or plain arrays for strings) and coordinates in flat
 * Float64Arrays. Here each attribute is evaluated **over whole columns**
 * (`vectorise`): one loop per operator instead of one closure call per
 * feature per node. The output is the same `Columns` value, so the GPU target
 * uploads it as it is (`Gpu.Columns` is not modified).
 *
 * What vectorises: `Lit`, `Get`, arithmetic, comparisons, `!`/`all`/`any`,
 * `coalesce`, `Match`, `Case`, `Curve`. A named derivation vectorises when the
 * file stores it as a column (`stored: { load: "__load" }`); otherwise it runs
 * per row on an input object built from its input columns (the slow path,
 * counted in `Stats.perRow`). String ops (`concat`, `upcase`) run per row.
 *
 * `rows` (the uploaded features as objects, used by picking and restyle) is
 * built only when asked: it is most of the cost this module avoids.
 */
import type { CogpBatch } from "@cogp/reader"
import { type Expr, Evaluate, Gpu } from "@stagemap/style"
import { derivationInputs } from "./CogpAccess.ts"

type Node = Expr.Node
type Vec = { readonly scalar: true; readonly v: unknown } | { readonly scalar: false; readonly a: ArrayLike<unknown> }

export interface Options {
  /** Derived fields stored as columns, by derived field name. */
  readonly stored?: Readonly<Record<string, string>>
  /** Also build `rows` (one object per uploaded feature). Default false: `rows` is empty. */
  readonly rows?: boolean
}

export interface Stats {
  /** Nodes that fell back to per-row evaluation, with why. */
  readonly perRow: ReadonlyArray<string>
}

const scalar = (v: unknown): Vec => ({ scalar: true, v })
const at = (x: Vec, i: number): unknown => (x.scalar ? x.v : x.a[i])

/** Columns as the evaluator sees them: `null` stays `null`; bigints become numbers. */
export type ColumnSet = Readonly<Record<string, ArrayLike<unknown>>>

/**
 * Compile a feature-tier node into a function over columns. Uses the same
 * operator table as `Evaluate` (so results agree), applied per element.
 */
export const vectorise = (n: Node, options: Pick<Options, "stored"> = {}, perRow: Array<string> = []): ((cols: ColumnSet, length: number) => Vec) => {
  const go = (m: Node): ((cols: ColumnSet, length: number) => Vec) => {
    switch (m._tag) {
      case "Lit": {
        const v = scalar(m.value)
        return () => v
      }
      case "Get": {
        const field = m.field
        return (cols) => {
          const a = cols[field]
          return a ? { scalar: false, a } : scalar(null)
        }
      }
      case "Derived": {
        const column = options.stored?.[m.field]
        if (column) return (cols) => ({ scalar: false, a: cols[column] ?? [] })
        perRow.push(`${m.field}: derivation run per row (not stored as a column)`)
        const inputs = derivationInputs(m.name) ?? []
        const fn = m.fn
        return (cols, length) => {
          const out = new Array<unknown>(length)
          const ins = inputs.map((k) => [k, cols[k]] as const)
          for (let i = 0; i < length; i++) {
            const p: Record<string, unknown> = {}
            for (const [k, a] of ins) p[k] = a?.[i] ?? null
            out[i] = fn(p)
          }
          return { scalar: false, a: out }
        }
      }
      case "Call": {
        const f = Evaluate.ops[m.op]
        if (!f) throw new Error(`no evaluator for "${m.op}"`)
        const args = m.args.map(go)
        const numeric = ["+", "-", "*", "/", "min", "max", "sqrt"].includes(m.op)
        if (m.op === "concat" || m.op === "upcase" || m.op === "to-string") perRow.push(`${m.op}: string op per row`)
        return (cols, length) => {
          const xs = args.map((a) => a(cols, length))
          if (xs.every((x) => x.scalar)) return scalar(f(...xs.map((x) => (x as { v: unknown }).v)))
          const out = numeric ? new Float64Array(length) : new Array<unknown>(length)
          if (xs.length === 2) {
            const [a, b] = xs as [Vec, Vec]
            if (!a.scalar && !b.scalar) for (let i = 0; i < length; i++) out[i] = f(a.a[i], b.a[i]) as never
            else if (!a.scalar) for (let i = 0, bv = (b as { v: unknown }).v; i < length; i++) out[i] = f(a.a[i], bv) as never
            else for (let i = 0, av = a.v, ba = (b as { a: ArrayLike<unknown> }).a; i < length; i++) out[i] = f(av, ba[i]) as never
          } else if (xs.length === 1) {
            const a = (xs[0] as { a: ArrayLike<unknown> }).a
            for (let i = 0; i < length; i++) out[i] = f(a[i]) as never
          } else {
            const vals = new Array<unknown>(xs.length)
            for (let i = 0; i < length; i++) {
              for (let k = 0; k < xs.length; k++) vals[k] = at(xs[k]!, i)
              out[i] = f(...vals) as never
            }
          }
          return { scalar: false, a: out }
        }
      }
      case "Match": {
        const input = go(m.input)
        const cases = m.cases.map(([k, o]) => [k, go(o)] as const)
        const fallback = go(m.fallback)
        return (cols, length) => {
          const x = input(cols, length)
          const outs = new Map<unknown, Vec>()
          for (const [k, o] of cases) if (!outs.has(k)) outs.set(k, o(cols, length))
          const fb = fallback(cols, length)
          if (x.scalar) return outs.get(x.v) ?? fb
          const out = new Array<unknown>(length)
          for (let i = 0; i < length; i++) out[i] = at(outs.get(x.a[i]) ?? fb, i)
          return { scalar: false, a: out }
        }
      }
      case "Case": {
        const branches = m.branches.map(([c, o]) => [go(c), go(o)] as const)
        const fallback = go(m.fallback)
        return (cols, length) => {
          const bs = branches.map(([c, o]) => [c(cols, length), o(cols, length)] as const)
          const fb = fallback(cols, length)
          const out = new Array<unknown>(length)
          for (let i = 0; i < length; i++) {
            let v: unknown = at(fb, i)
            for (const [c, o] of bs) {
              if (at(c, i)) {
                v = at(o, i)
                break
              }
            }
            out[i] = v
          }
          return { scalar: false, a: out }
        }
      }
      case "Curve": {
        // rare in the feature tier (a curve over a field, not zoom): evaluate per element with Evaluate on a one-field env
        perRow.push("curve over a field: per row")
        const input = go(m.input)
        const node = m
        return (cols, length) => {
          const x = input(cols, length)
          const out = new Array<unknown>(length)
          for (let i = 0; i < length; i++) {
            out[i] = Evaluate.node({ ...node, input: { _tag: "Lit", value: at(x, i) } } as Node, {})
          }
          return { scalar: false, a: out }
        }
      }
      default:
        throw new Error(`${m._tag} is not a feature-tier node`)
    }
  }
  return go(n)
}

/** Point i's position: the first coordinate of its first ring (the GeoArrow layout `@cogp/reader` uses for every type). */
const firstCoord = (g: NonNullable<CogpBatch["geometry"]>, i: number) => g.ringOffsets[g.polygonOffsets[g.geometryOffsets[i]!]!]!

/** The GPU target's columns for one layer, from a batch. Same output as `Gpu.Columns.build` over the same features. */
export const columns = (
  plan: Gpu.Lower.Lowered,
  dict: Gpu.Encode.Dictionary,
  batch: CogpBatch,
  options: Options = {}
): { readonly columns: Gpu.Columns.Columns; readonly stats: Stats } => {
  const g = batch.geometry
  if (!g) throw new Error("CogpGpu.columns: the batch has no geometry")
  const perRow: Array<string> = []
  const n = batch.length
  const cols: Record<string, ArrayLike<unknown>> = {}
  for (const [k, v] of Object.entries(batch.columns)) {
    // int64 columns come as bigint; the evaluator works on numbers
    cols[k] = v instanceof BigInt64Array ? Float64Array.from(v, Number) : v
  }

  // the upload filter, over columns
  let keep: Uint32Array
  if (plan.upload) {
    const m = vectorise(plan.upload, options, perRow)(cols, n)
    const idx: Array<number> = []
    for (let i = 0; i < n; i++) if (at(m, i)) idx.push(i)
    keep = Uint32Array.from(idx)
  } else keep = Uint32Array.from({ length: n }, (_, i) => i)
  const features = keep.length
  const all = features === n

  // attributes, over columns
  const attrs = plan.attributes.map((a) => {
    const v = vectorise(a.node, options, perRow)(cols, n)
    const size = a.ty === "color" ? 4 : 1
    const out = new Float32Array(features * size)
    if (a.ty === "color") {
      const memo = new Map<unknown, Gpu.Ir.RGBA>()
      for (let j = 0; j < features; j++) {
        const x = at(v, keep[j]!)
        let c = memo.get(x)
        if (!c) memo.set(x, c = Gpu.Encode.rgba(x))
        out.set(c, j * 4)
      }
    } else if (a.ty === "bool") {
      for (let j = 0; j < features; j++) out[j] = at(v, keep[j]!) ? 1 : 0
    } else if (!v.scalar && v.a instanceof Float64Array) {
      for (let j = 0; j < features; j++) out[j] = v.a[keep[j]!]!
    } else {
      for (let j = 0; j < features; j++) out[j] = Gpu.Encode.encode(dict, at(v, keep[j]!))
    }
    return out
  })

  const idCol = cols[plan.idField] ?? batch.rowIndex
  const ids = new Array<string | number>(features)
  const index = new Map<string | number, number>()
  for (let j = 0; j < features; j++) {
    const id = idCol[all ? j : keep[j]!] as string | number
    ids[j] = id
    index.set(id, j)
  }

  // geometry, per primitive: positions straight from the flat coordinate arrays
  const { x, y } = g
  const [sx, sy] = g.scale
  const [ox, oy] = g.offset
  const merc = (k: number) => Gpu.Columns.mercator(ox + sx * x[k]!, oy + sy * y[k]!)
  let count = 0
  if (plan.kind === "circle") count = features
  else {
    for (let j = 0; j < features; j++) {
      const i = keep[j]!
      if (g.types[i] !== 2) continue
      const r = g.polygonOffsets[g.geometryOffsets[i]!]!
      count += Math.max(0, g.ringOffsets[r + 1]! - g.ringOffsets[r]! - 1)
    }
  }
  const points = new Float64Array(count * (plan.kind === "circle" ? 2 : 4))
  const featureOf = new Uint32Array(count)
  let k = 0
  for (let j = 0; j < features; j++) {
    const i = keep[j]!
    if (plan.kind === "circle" && g.types[i] === 1) {
      const [mx, my] = merc(firstCoord(g, i))
      points[k * 2] = mx
      points[k * 2 + 1] = my
      featureOf[k++] = j
    } else if (plan.kind === "line" && g.types[i] === 2) {
      const r = g.polygonOffsets[g.geometryOffsets[i]!]!
      const c0 = g.ringOffsets[r]!, c1 = g.ringOffsets[r + 1]!
      let prev = c1 > c0 ? merc(c0) : undefined
      for (let c = c0 + 1; c < c1; c++) {
        const next = merc(c)
        points[k * 4] = prev![0], points[k * 4 + 1] = prev![1], points[k * 4 + 2] = next[0], points[k * 4 + 3] = next[1]
        featureOf[k++] = j
        prev = next
      }
    }
  }
  const origin: readonly [number, number] = count ? [points[0]!, points[1]!] : [0, 0]

  const vertex = new Map<string, { size: number; data: Float32Array }>()
  const index1 = new Float32Array(count)
  for (let j = 0; j < count; j++) index1[j] = featureOf[j]!
  if (plan.kind === "circle") {
    const pos = new Float32Array(count * 2)
    for (let j = 0; j < count; j++) {
      pos[j * 2] = points[j * 2]! - origin[0]
      pos[j * 2 + 1] = points[j * 2 + 1]! - origin[1]
    }
    vertex.set("a_pos", { size: 2, data: pos })
  } else {
    const p0 = new Float32Array(count * 2), p1 = new Float32Array(count * 2), caps = new Float32Array(count)
    for (let j = 0; j < count; j++) {
      p0[j * 2] = points[j * 4]! - origin[0]
      p0[j * 2 + 1] = points[j * 4 + 1]! - origin[1]
      p1[j * 2] = points[j * 4 + 2]! - origin[0]
      p1[j * 2 + 1] = points[j * 4 + 3]! - origin[1]
      const first = j === 0 || featureOf[j - 1] !== featureOf[j]
      const last = j === count - 1 || featureOf[j + 1] !== featureOf[j]
      caps[j] = (first ? 1 : 0) | (last ? 2 : 0)
    }
    vertex.set("a_p0", { size: 2, data: p0 })
    vertex.set("a_p1", { size: 2, data: p1 })
    vertex.set("a_caps", { size: 1, data: caps })
  }
  vertex.set("a_index", { size: 1, data: index1 })
  plan.attributes.forEach((a, s) => {
    const size = a.ty === "color" ? 4 : 1
    const perFeature = attrs[s]!
    if (plan.kind === "circle") vertex.set(a.name, { size, data: perFeature })
    else {
      const data = new Float32Array(count * size)
      for (let j = 0; j < count; j++) for (let c = 0; c < size; c++) data[j * size + c] = perFeature[featureOf[j]! * size + c]!
      vertex.set(a.name, { size, data })
    }
  })

  let rows: Array<Gpu.Columns.Row> = []
  if (options.rows) {
    const names = Object.keys(batch.columns)
    rows = new Array(features)
    for (let j = 0; j < features; j++) {
      const i = keep[j]!
      const p: Record<string, unknown> = {}
      for (const name of names) p[name] = cols[name]![i]
      const c = firstCoord(g, i)
      rows[j] = { geometry: { type: "Point", coordinates: [ox + sx * x[c]!, oy + sy * y[c]!] } as Gpu.Columns.Row["geometry"], properties: p }
    }
  }
  return { columns: { features, count, origin, vertex, attrs, points, featureOf, ids, index, rows }, stats: { perRow: [...new Set(perRow)] } }
}
