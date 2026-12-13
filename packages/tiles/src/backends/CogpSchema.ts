/**
 * Typed sources from a COGP (or any GeoParquet) footer, as `Xyz.sources` does
 * from TileJSON: the Parquet schema gives each column's physical and logical
 * type, so an Effect Schema is built at run time (`schemaOf`, `source`) or
 * written out as TypeScript for `tsc` (`codegen`).
 *
 * | Parquet                                  | Schema                         |
 * |------------------------------------------|--------------------------------|
 * | BYTE_ARRAY + UTF8/STRING (or ENUM, JSON) | `Schema.String`                |
 * | INT32, FLOAT, DOUBLE, INT_8…INT_32       | `Schema.Number`                |
 * | INT64                                    | `Schema.BigInt` (hyparquet decodes int64 as bigint: `Expr` arithmetic won't take it) |
 * | BOOLEAN                                  | `Schema.Boolean`               |
 * | OPTIONAL                                 | `Schema.NullOr(…)`             |
 * | groups (struct, list, map), other bytes  | `Schema.Unknown`               |
 *
 * Geometry columns, the overview column and the bbox covering are left out;
 * the geometry type comes from `geo.columns[primary].geometry_types`.
 *
 * Better than TileJSON: types are exact and nullability is declared. Not
 * recoverable from the footer: literal unions (`"bus" | "metro"`), which a
 * Schema-typed `match` needs; min/max statistics hint at ranges, not sets.
 */
import type { CogpReader } from "@cogp/reader"
import { Source } from "@stagemap/style"
import * as Schema from "effect/Schema"

interface SchemaElement {
  readonly name: string
  readonly type?: string
  readonly converted_type?: string
  readonly logical_type?: { readonly type?: string }
  readonly repetition_type?: string
  readonly num_children?: number
}

export type FieldType = "String" | "Number" | "BigInt" | "Boolean" | "Unknown"

export interface Field {
  readonly name: string
  readonly type: FieldType
  readonly nullable: boolean
  /** Physical/logical type as stored, for the report. */
  readonly parquet: string
}

const typeOf = (e: SchemaElement): FieldType => {
  if (e.num_children) return "Unknown"
  const logical = e.logical_type?.type, converted = e.converted_type
  switch (e.type) {
    case "BYTE_ARRAY":
      return logical === "STRING" || logical === "ENUM" || logical === "JSON" || converted === "UTF8" || converted === "ENUM" || converted === "JSON" ? "String" : "Unknown"
    case "INT32":
    case "FLOAT":
    case "DOUBLE":
      return logical === "DATE" || converted === "DATE" || converted === "TIME_MILLIS" ? "Unknown" : "Number"
    case "INT64":
      return logical === "TIMESTAMP" || converted?.startsWith("TIMESTAMP") ? "Unknown" : "BigInt"
    case "BOOLEAN":
      return "Boolean"
    default:
      return "Unknown"
  }
}

/** Top-level attribute columns of the file, with their types. */
export const fields = (reader: CogpReader): ReadonlyArray<Field> => {
  const schema = (reader.metadata as unknown as { readonly schema: ReadonlyArray<SchemaElement> }).schema
  const geo = reader.geo as unknown as {
    readonly columns: Record<string, unknown>
    readonly lod?: { readonly overviews?: { readonly column?: string } }
    readonly primary_column: string
  }
  const covering = (geo.columns[geo.primary_column] as { readonly covering?: { readonly bbox?: Record<string, ReadonlyArray<string>> } } | undefined)?.covering
  const excluded = new Set([...Object.keys(geo.columns), ...(geo.lod?.overviews?.column ? [geo.lod.overviews.column] : []),
    ...Object.values(covering?.bbox ?? {}).map((p) => p[0]!)])
  const out: Array<Field> = []
  // a flat depth-first list: the root, then each top-level element followed by its subtree
  let i = 1
  const skip = (at: number): number => {
    let next = at + 1
    for (let c = 0; c < (schema[at]!.num_children ?? 0); c++) next = skip(next)
    return next
  }
  while (i < schema.length) {
    const e = schema[i]!
    if (!excluded.has(e.name)) {
      out.push({
        name: e.name,
        type: typeOf(e),
        nullable: e.repetition_type !== "REQUIRED",
        parquet: [e.type ?? "group", e.logical_type?.type ?? e.converted_type].filter(Boolean).join("/")
      })
    }
    i = skip(i)
  }
  return out
}

const base = { String: Schema.String, Number: Schema.Number, BigInt: Schema.BigInt, Boolean: Schema.Boolean, Unknown: Schema.Unknown } as const

/** The Effect Schema of the file's attributes. */
export const schemaOf = (reader: CogpReader, options: { readonly nullable?: boolean } = {}) =>
  Schema.Struct(Object.fromEntries(fields(reader).map((f) => {
    const s: Schema.Top = base[f.type]
    return [f.name, f.nullable && options.nullable !== false ? Schema.NullOr(s) : s]
  })) as Record<string, Schema.Top>)

export const geometryOf = (reader: CogpReader): Source.Geometry => {
  const geo = reader.geo as unknown as { readonly columns: Record<string, { readonly geometry_types?: ReadonlyArray<string> }>; readonly primary_column: string }
  const types = geo.columns[geo.primary_column]?.geometry_types ?? []
  return types.some((t) => t.includes("Polygon")) ? "Polygon" : types.some((t) => t.includes("LineString")) ? "LineString" : "Point"
}

/** Properties of a source known only at run time. */
export type Dynamic = Readonly<Record<string, unknown>>

/** A typed `Source` for the file. `idField` defaults to `"id"` when there is one, else the first column. */
export const source = (reader: CogpReader, id: string, options: { readonly idField?: string; readonly nullable?: boolean } = {}): Source.Source<string, Dynamic> => {
  const names = fields(reader).map((f) => f.name)
  const idField = options.idField ?? (names.includes("id") ? "id" : names[0] ?? "id")
  return Source.geojson(id, { schema: schemaOf(reader, options), geometry: geometryOf(reader), idField }) as unknown as Source.Source<string, Dynamic>
}

const ident = (s: string) => (/^[A-Za-z_$][\w$]*$/.test(s) ? s : JSON.stringify(s))

/** TypeScript for the same Source, for compile-time types. */
export const codegen = (reader: CogpReader, options: { readonly id: string; readonly from: string; readonly idField?: string; readonly nullable?: boolean }): string => {
  const fs = fields(reader)
  const names = fs.map((f) => f.name)
  const idField = options.idField ?? (names.includes("id") ? "id" : names[0] ?? "id")
  const camel = options.id.replace(/[^A-Za-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : "")).replace(/^\d/, "_$&")
  return [
    `// Generated from ${options.from} by CogpSchema.codegen: do not edit.`,
    `// Types come from the Parquet schema in the file's footer.`,
    `import { Source } from "@stagemap/style"`,
    `import * as Schema from "effect/Schema"`,
    "",
    `export const ${camel} = Source.geojson(${JSON.stringify(options.id)}, {`,
    `  schema: Schema.Struct({`,
    ...fs.map((f) => {
      const t = `Schema.${f.type}`
      return `    ${ident(f.name)}: ${f.nullable && options.nullable !== false ? `Schema.NullOr(${t})` : t}, // ${f.parquet}`
    }),
    `  }),`,
    `  geometry: ${JSON.stringify(geometryOf(reader))},`,
    `  idField: ${JSON.stringify(idField)}`,
    `})`,
    ""
  ].join("\n")
}
