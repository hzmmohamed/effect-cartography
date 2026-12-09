/**
 * Sources are typed by an Effect Schema of their feature properties. The same
 * Schema types expressions (`stop.riders` is `Expr<number, "feature:stops">`),
 * checks data handed to the map, and decodes features coming back from it.
 */
import * as Schema from "effect/Schema"
import * as SchemaRepresentation from "effect/SchemaRepresentation"
import * as Expr from "./Expr.ts"
import type { Feature } from "./Runtime.ts"
import type { Envelope } from "./Validation.ts"

export type Geometry = "Point" | "LineString" | "Polygon"

/** Typed accessors for a source's feature properties. */
export type Fields<S extends string, P> = { readonly [K in keyof P & string]: Expr.Expr<P[K], `feature:${S}`> }

export interface Source<S extends string, P> {
  readonly _tag: "Source"
  readonly id: S
  readonly geometry: Geometry
  readonly schema: Schema.Codec<P, any>
  readonly idField: keyof P & string
  readonly fields: Fields<S, P>
}

export type AnySource = Source<string, any>
export type PropertiesOf<Src> = Src extends Source<any, infer P> ? P : never

export const geojson = <const S extends string, Fs extends Schema.Struct.Fields>(
  id: S,
  options: {
    readonly schema: Schema.Struct<Fs>
    readonly geometry: Geometry
    readonly idField: keyof Fs & string
  }
): Source<S, Schema.Struct<Fs>["Type"]> => {
  const fields = Object.fromEntries(
    Object.keys(options.schema.fields).map((field) => [field, Expr.make({ _tag: "Get", source: id, field })])
  )
  return {
    _tag: "Source",
    id,
    geometry: options.geometry,
    schema: options.schema as any,
    idField: options.idField as any,
    fields: fields as any
  }
}

/**
 * A field computed on the host from a feature's properties. The compiler
 * records the function; `Runtime.setData` runs it once per feature and writes
 * the result into a hidden property that GPU-side expressions read.
 */
export const derive = <S extends string, P, A>(
  source: Source<S, P>,
  field: string,
  fn: (properties: P) => A
): Expr.Expr<A, `feature:${S}`> => Expr.make({ _tag: "Derived", source: source.id, field, fn })

/** The name the compiler gives a derived field in tile data. */
export const derivedProperty = (field: string) => `__${field}`

/** Decode a feature's properties as they come back from MapLibre (e.g. a click). */
export const decode = <P>(source: Source<string, P>, properties: unknown): P =>
  Schema.decodeUnknownSync(source.schema as any)(properties) as P

// ── schema identity ──────────────────────────────────────────────────────────

const hashes = new WeakMap<AnySource, string>()

/**
 * A short, deterministic fingerprint of the source's Schema: 16 hex digits.
 *
 * It hashes Effect's own serialisable form of the AST
 * (`Schema.toRepresentation` → `SchemaRepresentation.toJson`), with object keys
 * sorted and documentation annotations (`title`, `description`, `examples`, …)
 * dropped. So adding, removing, renaming, retyping or narrowing a field changes
 * it; rewording a description, or building the same Schema in another process
 * (a server, a worker), does not. The source id is not part of it: two sources
 * with the same Schema share a hash.
 */
export const schemaHash = (source: AnySource): string => {
  let h = hashes.get(source)
  if (h === undefined) {
    const json = SchemaRepresentation.toJson(Schema.toRepresentation(source.schema as Schema.Codec<unknown, unknown>))
    hashes.set(source, (h = fnv64(canonical(json))))
  }
  return h
}

/**
 * Stamp features with the hash of the Schema they were made against. Call it
 * where the data is produced (it is typed, so producing it already proved the
 * rows); `Runtime.load` under `Validation.HashMatch` then skips checking when
 * the stamp matches the client's own Schema, and checks everything when it doesn't.
 */
export const envelope = <S extends string, P>(source: Source<S, P>, features: ReadonlyArray<Feature<P>>): Envelope<P> => ({
  schema: schemaHash(source),
  features
})

const docAnnotations = new Set(["title", "description", "documentation", "examples", "default", "identifier", "message"])

/** JSON with sorted keys and no documentation annotations: equal Schemas give equal strings. */
const canonical = (u: unknown, inAnnotations = false): string => {
  if (Array.isArray(u)) return `[${u.map((x) => canonical(x)).join(",")}]`
  if (u && typeof u === "object") {
    const entries = Object.entries(u as Record<string, unknown>)
      .filter(([k, v]) => v !== undefined && !(inAnnotations && docAnnotations.has(k)))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    const body = entries
      .map(([k, v]) => [k, canonical(v, k === "annotations")] as const)
      .filter(([k, v]) => !(k === "annotations" && v === "{}")) // only doc annotations: same as none
      .map(([k, v]) => `${JSON.stringify(k)}:${v}`)
    return `{${body.join(",")}}`
  }
  return JSON.stringify(u)
}

/** FNV-1a, 64-bit (as two 32-bit halves, since this runs on doubles). Not cryptographic: it detects drift, not tampering. */
const fnv64 = (s: string): string => {
  let h0 = 0x2325, h1 = 0x8422, h2 = 0x9ce4, h3 = 0xcbf2 // offset basis 0xcbf29ce484222325, 16-bit limbs
  for (let i = 0; i < s.length; i++) {
    h0 ^= s.charCodeAt(i)
    // multiply by the FNV prime 0x100000001b3 = 2^40 + 0x1b3
    const t0 = h0 * 0x1b3, t1 = h1 * 0x1b3, t2 = h2 * 0x1b3 + (h0 << 8), t3 = h3 * 0x1b3 + (h1 << 8)
    h0 = t0 & 0xffff
    const c1 = t1 + (t0 >>> 16)
    h1 = c1 & 0xffff
    const c2 = t2 + (c1 >>> 16)
    h2 = c2 & 0xffff
    h3 = (t3 + (c2 >>> 16)) & 0xffff
  }
  return [h3, h2, h1, h0].map((x) => x.toString(16).padStart(4, "0")).join("")
}
