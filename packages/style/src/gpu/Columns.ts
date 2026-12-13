/**
 * Features → typed columns: the one pass over the data, at `setData`. Each
 * feature-tier attribute runs here once per feature (a compiled closure, see
 * `Closure.ts`), strings are encoded, and positions become mercator
 * coordinates relative to an origin (float32 keeps about 1 cm at z18 that way;
 * past z18 it would need relative-to-centre treatment).
 *
 * The columns stay on the host too: picking reads positions and attributes
 * from them, and a restyle that keeps the attribute layout re-uploads them
 * without touching the features again.
 *
 * `Columns` is plain data (typed arrays, arrays and maps), so another
 * producer can fill it: `Worker.ts` builds the typed arrays in a Web Worker
 * with this same function and the host adds `ids`, `index` and `rows`.
 * `ColumnPlan` is the part of a layer plan a build reads.
 */
import type { Geometry } from "../Runtime.ts"
import * as Closure from "./Closure.ts"
import { type Dictionary, encode, rgba } from "./Encode.ts"
import type { Lowered } from "./Lower.ts"

export const mercator = (lng: number, lat: number): readonly [number, number] => [
  (lng + 180) / 360,
  (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / 360
]

export interface Columns {
  /** Features uploaded (after the upload filter). */
  readonly features: number
  /** Primitives drawn: one per feature for circles, one per segment for lines. */
  readonly count: number
  readonly origin: readonly [number, number]
  /** Per-primitive vertex data, by attribute name (`a_pos`, `a_index`, `a_f0`, …), with its size. */
  readonly vertex: ReadonlyMap<string, { readonly size: number; readonly data: Float32Array }>
  /** Per-feature attribute values by slot: one float, or four for a colour. */
  readonly attrs: ReadonlyArray<Float32Array>
  /** Absolute mercator coordinates per primitive, in doubles: x, y for a circle; x0, y0, x1, y1 for a segment. */
  readonly points: Float64Array
  /** Primitive → feature index. */
  readonly featureOf: Uint32Array
  /** Feature index → id, and back. */
  readonly ids: ReadonlyArray<string | number>
  readonly index: ReadonlyMap<string | number, number>
  /** The uploaded features, in feature-index order. */
  readonly rows: ReadonlyArray<Row>
}

export interface Row {
  readonly geometry: Geometry
  readonly properties: unknown
}

/** What a column build reads from a layer plan. */
export type ColumnPlan = Pick<Lowered, "kind" | "idField" | "upload" | "attributes">

export const build = (plan: ColumnPlan, dict: Dictionary, rows: ReadonlyArray<Row>): Columns => buildIndexed(plan, dict, rows).columns

/** `build`, also saying which input rows were kept (by the upload filter), in order. */
export const buildIndexed = (
  plan: ColumnPlan,
  dict: Dictionary,
  rows: ReadonlyArray<Row>
): { readonly columns: Columns; readonly kept: Uint32Array } => {
  const keep = plan.upload ? Closure.compile(plan.upload) : undefined
  const attrFns = plan.attributes.map((a) => Closure.compile(a.node))
  const kept: Array<Row> = []
  const keptAt: Array<number> = []
  for (let r = 0; r < rows.length; r++) {
    if (keep && !keep(rows[r]!.properties as Closure.Properties)) continue
    kept.push(rows[r]!)
    keptAt.push(r)
  }
  const features = kept.length

  // attributes, per feature
  const attrs = plan.attributes.map((a) => new Float32Array(features * (a.ty === "color" ? 4 : 1)))
  const ids = new Array<string | number>(features)
  const index = new Map<string | number, number>()
  for (let i = 0; i < features; i++) {
    const p = kept[i]!.properties as Closure.Properties
    for (let s = 0; s < attrFns.length; s++) {
      const v = attrFns[s]!(p)
      const spec = plan.attributes[s]!
      if (spec.ty === "color") attrs[s]!.set(rgba(v), i * 4)
      else attrs[s]![i] = spec.ty === "bool" ? (v ? 1 : 0) : encode(dict, v)
    }
    const id = p[plan.idField] as string | number
    ids[i] = id
    index.set(id, i)
  }

  // geometry, per primitive
  let count = 0
  if (plan.kind === "circle") count = features
  else {
    for (const r of kept) {
      if (r.geometry.type === "LineString") count += Math.max(0, r.geometry.coordinates.length - 1)
    }
  }
  const points = new Float64Array(count * (plan.kind === "circle" ? 2 : 4))
  const featureOf = new Uint32Array(count)
  let k = 0
  for (let i = 0; i < features; i++) {
    const g = kept[i]!.geometry
    if (plan.kind === "circle" && g.type === "Point") {
      const [x, y] = mercator(g.coordinates[0], g.coordinates[1])
      points[k * 2] = x
      points[k * 2 + 1] = y
      featureOf[k++] = i
    } else if (plan.kind === "line" && g.type === "LineString") {
      const c = g.coordinates
      let prev = c.length ? mercator(c[0]![0], c[0]![1]) : undefined
      for (let j = 1; j < c.length; j++) {
        const next = mercator(c[j]![0], c[j]![1])
        points.set([prev![0], prev![1], next[0], next[1]], k * 4)
        featureOf[k++] = i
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
    const p0 = new Float32Array(count * 2)
    const p1 = new Float32Array(count * 2)
    const caps = new Float32Array(count)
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
      for (let j = 0; j < count; j++) {
        const f = featureOf[j]!
        for (let c = 0; c < size; c++) data[j * size + c] = perFeature[f * size + c]!
      }
      vertex.set(a.name, { size, data })
    }
  })
  return { columns: { features, count, origin, vertex, attrs, points, featureOf, ids, index, rows: kept }, kept: Uint32Array.from(keptAt) }
}
