/**
 * Sources are typed by an Effect Schema of their feature properties. The same
 * Schema types expressions (`stop.riders` is `Expr<number, "feature:stops">`),
 * checks data handed to the map, and decodes features coming back from it.
 */
import * as Schema from "effect/Schema"
import * as Expr from "./Expr.ts"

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
