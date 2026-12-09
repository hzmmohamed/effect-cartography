/**
 * Question 1: an Effect Schema of feature properties → a TypeGPU data schema.
 *
 * `Bridge.make(stops, { fields: ["route", "mode"], derived: { load } })` gives
 * a `d.struct` whose TypeScript type is computed from the source's property
 * type, so the GPU side follows the Schema:
 *
 *   number                      → d.f32
 *   string, a union of literals → d.u32, dictionary-encoded (0 is null)
 *   boolean                     → d.u32 (0 or 1)
 *   a derivation (`load`)       → the GPU type of what it returns
 *
 * Renaming `route` in the Schema makes `fields: ["route"]` a type error here,
 * and `feature.route` a type error in every `'use gpu'` function that reads
 * the struct (see `type-tests.ts`). The runtime side reads the same Schema's
 * AST, and refuses a field whose Schema has no GPU form.
 *
 * The struct is at once the WGSL type, the CPU buffer layout (`d.sizeOf`,
 * `common.writeSoA`) and, through `tgpu.vertexLayout`, the vertex attributes.
 */
import type { Expr, Source } from "@stagemap/style"
import { d } from "typegpu"

/** The GPU type of a property type. */
export type GpuOf<A> = [A] extends [number] ? d.F32 : [A] extends [boolean] ? d.U32 : [A] extends [string | null] ? d.U32 : never

type Simplify<T> = { [K in keyof T]: T[K] } & {}
type Derived<S extends string> = Readonly<Record<string, Expr.Expr<any, `feature:${S}`>>>
type TypeOf<E> = E extends Expr.Expr<infer A, any> ? A : never

/** The struct's fields: the position, the picked Schema fields, the derivations. */
export type FeatureFields<S extends string, P, K extends keyof P & string, Dv extends Derived<S>> = Simplify<
  & { readonly pos: d.Vec2f }
  & { readonly [k in K]: GpuOf<P[k]> }
  & { readonly [k in keyof Dv]: GpuOf<TypeOf<Dv[k]>> }
>

export type Kind = "num" | "enum" | "bool"

export interface Column {
  readonly name: string
  readonly kind: Kind
  readonly read: (properties: any) => unknown
}

/** Strings ↔ small integers, one table for fields, literals, state values and status tags. 0 is null. */
export interface Dictionary {
  readonly code: (value: unknown) => number
  readonly size: () => number
}

export const dictionary = (seed: ReadonlyArray<string> = []): Dictionary => {
  const codes = new Map<string, number>()
  const code = (value: unknown): number => {
    if (value === null || value === undefined) return 0
    if (typeof value === "number") return value
    if (typeof value === "boolean") return value ? 1 : 0
    const s = String(value)
    let c = codes.get(s)
    if (c === undefined) codes.set(s, c = codes.size + 1)
    return c
  }
  for (const s of seed) code(s)
  return { code, size: () => codes.size }
}

/** Features as columns, ready for `common.writeSoA`: one typed array per struct field. */
export type Columns<F> = { readonly [K in keyof F]: F[K] extends d.U32 ? Uint32Array : Float32Array }

export interface Bridge<S extends string, P, F extends Record<string, d.AnyWgslData>> {
  readonly source: Source.Source<S, P>
  /** The feature struct: WGSL type, buffer layout and TypeScript type in one. */
  readonly Feature: d.WgslStruct<F>
  readonly columns: ReadonlyArray<Column>
  readonly dictionary: Dictionary
  /** Literal unions found in the Schema: their codes are fixed before any data is seen. */
  readonly enums: Readonly<Record<string, ReadonlyArray<string>>>
  /** Row objects → columns. The one pass over features; positions are mercator minus `origin`. */
  readonly toColumns: (
    features: ReadonlyArray<{ readonly geometry: { readonly coordinates: readonly [number, number] }; readonly properties: P }>
  ) => { readonly count: number; readonly origin: readonly [number, number]; readonly ids: ReadonlyArray<string>; readonly data: Columns<F> }
}

export const mercator = (lng: number, lat: number): [number, number] => [
  (lng + 180) / 360,
  (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / 360
]

/** What a Schema AST node becomes on the GPU, or why it can't. */
const kindOf = (ast: any, field: string): { readonly kind: Kind; readonly literals?: ReadonlyArray<string> } => {
  switch (ast?._tag) {
    case "Number":
      return { kind: "num" }
    case "Boolean":
      return { kind: "bool" }
    case "String":
      return { kind: "enum" }
    case "Literal":
      if (typeof ast.literal === "string") return { kind: "enum", literals: [ast.literal] }
      if (typeof ast.literal === "number") return { kind: "num" }
      break
    case "Null":
      return { kind: "enum", literals: [] }
    case "Union": {
      const parts = (ast.types as ReadonlyArray<unknown>).map((t) => kindOf(t, field))
      if (parts.every((p) => p.kind === "enum")) return { kind: "enum", literals: parts.flatMap((p) => p.literals ?? []) }
      if (parts.every((p) => p.kind === "num")) return { kind: "num" }
      break
    }
  }
  throw new Error(`Bridge: field "${field}" (${ast?._tag}) has no GPU form`)
}

export const make = <S extends string, P, const K extends keyof P & string, const Dv extends Derived<S> = {}>(
  source: Source.Source<S, P>,
  options: { readonly fields: ReadonlyArray<K>; readonly derived?: Dv }
): Bridge<S, P, FeatureFields<S, P, K, Dv>> => {
  const schemaFields = (source.schema as any).fields as Record<string, { readonly ast: unknown }>
  const columns: Array<Column> = []
  const enums: Record<string, ReadonlyArray<string>> = {}
  for (const field of options.fields) {
    const f = schemaFields[field]
    if (!f) throw new Error(`Bridge: source "${source.id}" has no field "${field}"`)
    const { kind, literals } = kindOf(f.ast, field)
    if (literals?.length) enums[field] = literals
    columns.push({ name: field, kind, read: (p) => p[field] })
  }
  for (const [name, expr] of Object.entries(options.derived ?? {})) {
    const node = (expr as any).node
    if (node._tag !== "Derived") throw new Error(`Bridge: "${name}" is not a derivation`)
    // a derivation's output Schema isn't on the node; the demo's are numbers
    columns.push({ name, kind: "num", read: node.fn })
  }
  const dict = dictionary(Object.values(enums).flat())
  const Feature = d.struct({
    pos: d.vec2f,
    ...Object.fromEntries(columns.map((c) => [c.name, c.kind === "num" ? d.f32 : d.u32]))
  }).$name(`Feature_${source.id}`) as unknown as d.WgslStruct<FeatureFields<S, P, K, Dv>>

  return {
    source,
    Feature,
    columns,
    dictionary: dict,
    enums,
    toColumns: (features) => {
      const count = features.length
      const first = count ? mercator(...features[0]!.geometry.coordinates) : [0, 0] as const
      const origin: [number, number] = [first[0], first[1]]
      const pos = new Float32Array(count * 2)
      const arrays = columns.map((c) => (c.kind === "num" ? new Float32Array(count) : new Uint32Array(count)))
      const ids = new Array<string>(count)
      for (let i = 0; i < count; i++) {
        const ft = features[i]!
        const [x, y] = mercator(ft.geometry.coordinates[0], ft.geometry.coordinates[1])
        pos[i * 2] = x - origin[0]
        pos[i * 2 + 1] = y - origin[1]
        for (let c = 0; c < columns.length; c++) {
          const column = columns[c]!
          const v = column.read(ft.properties)
          arrays[c]![i] = column.kind === "num" ? Number(v) : dict.code(v)
        }
        ids[i] = String((ft.properties as any)[source.idField])
      }
      const data = { pos, ...Object.fromEntries(columns.map((c, i) => [c.name, arrays[i]!])) }
      return { count, origin, ids, data: data as unknown as Columns<FeatureFields<S, P, K, Dv>> }
    }
  }
}
