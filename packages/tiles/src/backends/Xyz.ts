/**
 * A remote XYZ tile server described by TileJSON. Two things come from it:
 *
 * - **a backend** (`make`): tiles as the server has them, so only the `raw`
 *   tier; asking for `prestyled` is a type error (`Backend.getTile`) or a
 *   `TierUnsupported` failure;
 * - **typed sources** (`sources`, `codegen`): TileJSON's `vector_layers` lists
 *   each layer's fields with a type (`"Number"`, `"String"`, `"Boolean"`). That
 *   becomes an Effect Schema, so a remote layer is a `Source` like any other and
 *   `Expr` checks what the style reads from it. At run time the field names are
 *   only known after the fetch (`Fields` is then a record of `unknown`-typed
 *   fields); `codegen` writes the same Schema to a `.ts` file for compile-time types.
 *
 * Fields described with anything other than a type name (OpenMapTiles puts prose
 * there) become `Schema.Unknown`: `Expr` won't do arithmetic on them until
 * someone says what they are.
 *
 * `serve` is the other end, for the demo and tests: a minimal XYZ server over a
 * `Catalog` (raw tiles, plus TileJSON with field types read from the data).
 */
import { Source } from "@stagemap/style"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { Catalog, Tile, TileRequest } from "../TileService.ts"
import { BackendError, type Encoding, fetchFailure, HttpStatus, make as makeBackend, type TileBackend } from "./Backend.ts"
import { layersOf } from "./PMTiles.ts"

// ── TileJSON ────────────────────────────────────────────────────────────────

export const VectorLayer = Schema.Struct({
  id: Schema.String,
  fields: Schema.Record(Schema.String, Schema.String),
  description: Schema.optionalKey(Schema.String),
  minzoom: Schema.optionalKey(Schema.Number),
  maxzoom: Schema.optionalKey(Schema.Number)
})
export type VectorLayer = typeof VectorLayer.Type

/** The parts of TileJSON 3.0 this reads, plus the tilestats geometry Tippecanoe and Martin write. */
export const TileJSON = Schema.Struct({
  tilejson: Schema.String,
  tiles: Schema.Array(Schema.String),
  name: Schema.optionalKey(Schema.String),
  minzoom: Schema.optionalKey(Schema.Number),
  maxzoom: Schema.optionalKey(Schema.Number),
  bounds: Schema.optionalKey(Schema.Array(Schema.Number)),
  format: Schema.optionalKey(Schema.String),
  vector_layers: Schema.optionalKey(Schema.Array(VectorLayer)),
  tilestats: Schema.optionalKey(Schema.Struct({
    layers: Schema.Array(Schema.Struct({ layer: Schema.String, geometry: Schema.optionalKey(Schema.String) }))
  }))
})
export type TileJSON = typeof TileJSON.Type

export class TileJSONError extends Data.TaggedError("TileJSONError")<{
  readonly url: string
  readonly reason: string
}> {}

/** A field's type, as TileJSON names it. */
export type FieldType = "Number" | "String" | "Boolean" | "Unknown"

export const fieldType = (described: string): FieldType => {
  const t = described.trim().toLowerCase()
  return t === "number" ? "Number" : t === "string" ? "String" : t === "boolean" ? "Boolean" : "Unknown"
}

const schemaOfType = { Number: Schema.Number, String: Schema.String, Boolean: Schema.Boolean, Unknown: Schema.Unknown } as const

/** The Effect Schema of a vector layer's properties, built at run time from `fields`. */
export const schemaOf = (layer: VectorLayer) =>
  Schema.Struct(Object.fromEntries(Object.entries(layer.fields).map(([k, v]) => [k, schemaOfType[fieldType(v)]])) as Record<
    string,
    Schema.Top
  >)

const geometryOf = (tj: TileJSON, layer: string): Source.Geometry => {
  const g = tj.tilestats?.layers.find((l) => l.layer === layer)?.geometry ?? "Point"
  return g.endsWith("LineString") ? "LineString" : g.endsWith("Polygon") ? "Polygon" : "Point"
}

/** Properties of a source known only at run time. */
export type Dynamic = Readonly<Record<string, unknown>>

/**
 * One typed `Source` per vector layer. `idField` picks each layer's id field
 * (default: `"id"` when the layer has one, else its first field).
 */
export const sources = (
  tj: TileJSON,
  options: { readonly idField?: Readonly<Record<string, string>> } = {}
): Record<string, Source.Source<string, Dynamic>> =>
  Object.fromEntries((tj.vector_layers ?? []).map((layer) => {
    const keys = Object.keys(layer.fields)
    const idField = options.idField?.[layer.id] ?? (keys.includes("id") ? "id" : keys[0] ?? "id")
    const source = Source.geojson(layer.id, { schema: schemaOf(layer), geometry: geometryOf(tj, layer.id), idField })
    return [layer.id, source as unknown as Source.Source<string, Dynamic>]
  }))

const ident = (s: string) => (/^[A-Za-z_$][\w$]*$/.test(s) ? s : JSON.stringify(s))
const camel = (s: string) => s.replace(/[^A-Za-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : "")).replace(/^\d/, "_$&")

/**
 * TypeScript for the same Sources, for compile-time types: one `Source.geojson`
 * per vector layer, with the Schema spelled out.
 */
export const codegen = (tj: TileJSON, options: { readonly from: string; readonly idField?: Readonly<Record<string, string>> }): string => {
  const lines = [
    `// Generated from ${options.from} by Xyz.codegen: do not edit.`,
    `// Fields come from TileJSON vector_layers; a field described other than Number/String/Boolean is Schema.Unknown.`,
    `import { Source } from "@stagemap/style"`,
    `import * as Schema from "effect/Schema"`,
    ""
  ]
  for (const layer of tj.vector_layers ?? []) {
    const keys = Object.keys(layer.fields)
    const idField = options.idField?.[layer.id] ?? (keys.includes("id") ? "id" : keys[0] ?? "id")
    lines.push(
      `export const ${camel(layer.id)} = Source.geojson(${JSON.stringify(layer.id)}, {`,
      `  schema: Schema.Struct({`,
      ...Object.entries(layer.fields).map(([k, v]) => `    ${ident(k)}: Schema.${fieldType(v)},`),
      `  }),`,
      `  geometry: ${JSON.stringify(geometryOf(tj, layer.id))},`,
      `  idField: ${JSON.stringify(idField)}`,
      `})`,
      ""
    )
  }
  return lines.join("\n")
}

/** Fetch and decode TileJSON; relative tile URLs are resolved against `url`. */
export const fetchTileJSON = (url: string, fetchImpl: typeof fetch = (...a) => fetch(...a)): Effect.Effect<TileJSON, TileJSONError> =>
  Effect.tryPromise({
    try: async (signal) => {
      const res = await fetchImpl(url, { signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.json() as unknown
    },
    catch: (e) => new TileJSONError({ url, reason: e instanceof Error ? e.message : String(e) })
  }).pipe(
    Effect.flatMap((u) =>
      Schema.decodeUnknownEffect(TileJSON)(u).pipe(Effect.mapError((issue) => new TileJSONError({ url, reason: String(issue) })))
    ),
    // URL() percent-encodes the template's braces; put them back
    Effect.map((tj) => ({ ...tj, tiles: tj.tiles.map((t) => new URL(t, new URL(url, base())).href.replace(/%7B/gi, "{").replace(/%7D/gi, "}")) }))
  )

/** The page's URL in a browser; a dummy origin in Node (where URLs must then be absolute). */
const base = () => (typeof location !== "undefined" ? location.href : "http://localhost/")

// ── the backend ──────────────────────────────────────────────────────────────

export interface Options<Enc extends Encoding> {
  readonly name?: string
  /** The TileJSON of a tileset of a dataset. Fetched once per URL. */
  readonly tilejson: (r: { readonly dataset: string; readonly source: string }) => string
  /** Default `"mvt"`; must match the TileJSON's `format` when it has one. */
  readonly encoding?: Enc
  /** For cache keys: what identifies the server's data (it can't bake our plans). Default: the TileJSON URL's tileset. */
  readonly version?: string
  readonly fetch?: typeof fetch
}

export const make = <const Enc extends Encoding = "mvt">(options: Options<Enc>): TileBackend<"raw", Enc> => {
  const name = options.name ?? "xyz"
  const encoding = (options.encoding ?? "mvt") as Enc
  const fetchImpl = options.fetch ?? ((...a) => fetch(...a))
  const docs = new Map<string, Promise<TileJSON>>()
  const doc = (url: string, signal: AbortSignal) => {
    let p = docs.get(url)
    if (!p) {
      // not tied to one tile's signal: other tiles share it
      docs.set(url, p = Effect.runPromise(fetchTileJSON(url, fetchImpl)))
      p.catch(() => docs.delete(url))
    }
    signal.throwIfAborted()
    return p
  }

  return makeBackend({
    name,
    storage: "xyz",
    encoding,
    tiers: ["raw"],
    version: `xyz:${options.version ?? "remote"}`,
    make: (request: TileRequest) =>
      Effect.tryPromise({
        try: async (signal): Promise<Tile> => {
          const t0 = performance.now()
          const tj = await doc(options.tilejson(request), signal)
          if (tj.format && tj.format !== encoding && !(encoding === "mvt" && tj.format === "pbf")) {
            throw new Final(`server sends ${tj.format}, expected ${encoding}`)
          }
          if ((tj.minzoom !== undefined && request.z < tj.minzoom) || (tj.maxzoom !== undefined && request.z > tj.maxzoom)) {
            return { bytes: new Uint8Array(0), layers: {}, ms: 0 }
          }
          const template = tj.tiles[(request.x + request.y) % tj.tiles.length]!
          const url = template.replace("{z}", String(request.z)).replace("{x}", String(request.x)).replace("{y}", String(request.y))
          const res = await fetchImpl(url, { signal })
          // many servers answer an empty tile with 204 or 404
          if (res.status === 204 || res.status === 404) return { bytes: new Uint8Array(0), layers: {}, ms: performance.now() - t0 }
          if (!res.ok) throw new HttpStatus(res.status, "")
          const bytes = new Uint8Array(await res.arrayBuffer())
          return { bytes, layers: encoding === "mvt" ? layersOf(bytes) : {}, ms: performance.now() - t0 }
        },
        catch: (e) =>
          e instanceof Final ? new BackendError({ backend: name, request, reason: e.message, retryable: false }) : fetchFailure(name, request, e)
      })
  })
}

class Final extends Error {}

// ── the server end (demo, tests) ────────────────────────────────────────────

/** A field's TileJSON type from sample values (as Tippecanoe does): mixed or absent types read as "String". */
const describe = (rows: ReadonlyArray<object>): Record<string, string> => {
  const types: Record<string, Set<string>> = {}
  for (const r of rows) {
    for (const [k, v] of Object.entries(r)) (types[k] ??= new Set()).add(typeof v)
  }
  return Object.fromEntries(Object.entries(types).map(([k, ts]) => {
    const t = ts.size === 1 ? [...ts][0] : "mixed"
    return [k, t === "number" ? "Number" : t === "boolean" ? "Boolean" : "String"]
  }))
}

export interface ServeOptions {
  readonly catalog: Catalog
  /** Features to describe a tileset's fields from (the first 1000 are sampled). */
  readonly sample: (dataset: string, source: string) => ReadonlyArray<{ readonly properties: object; readonly geometry: { readonly type: string } }>
  readonly bounds?: readonly [number, number, number, number]
}

interface Req {
  readonly url?: string | undefined
}
interface Res {
  statusCode: number
  setHeader(name: string, value: string): unknown
  end(body?: Uint8Array | string): unknown
}

/**
 * A minimal XYZ server: `/<dataset>/<source>.json` (TileJSON) and
 * `/<dataset>/<source>/<z>/<x>/<y>.pbf` (raw tiles, 204 when empty). The
 * TileJSON's tile URL is relative, so it works wherever the handler is mounted.
 */
export const serve = (options: ServeOptions) => (req: Req, res: Res, next?: () => void): void => {
  const path = (req.url ?? "").split("?")[0]!
  const doc = /^\/([^/]+)\/([^/]+)\.json$/.exec(path)
  const tile = /^\/([^/]+)\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\.pbf$/.exec(path)
  try {
    if (doc) {
      const [, dataset, source] = doc.map(decodeURIComponent) as [string, string, string]
      const rows = options.sample(dataset, source).slice(0, 1000)
      const tj: TileJSON = {
        tilejson: "3.0.0",
        name: `${source} (${dataset})`,
        tiles: [`${encodeURIComponent(source)}/{z}/{x}/{y}.pbf`],
        minzoom: 0,
        maxzoom: 14,
        format: "pbf",
        ...(options.bounds ? { bounds: [...options.bounds] } : {}),
        vector_layers: [{ id: source, fields: describe(rows.map((r) => r.properties)) }],
        tilestats: { layers: [{ layer: source, geometry: rows[0]?.geometry.type ?? "Point" }] }
      }
      res.statusCode = 200
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify(tj))
      return
    }
    if (tile) {
      const [, dataset, source, z, x, y] = tile.map(decodeURIComponent) as [string, string, string, string, string, string]
      const t = options.catalog(dataset).getTile({ source, z: +z, x: +x, y: +y, tier: "raw" })
      res.statusCode = t.bytes.byteLength > 0 && Object.values(t.layers).some((n) => n > 0) ? 200 : 204
      res.setHeader("content-type", "application/x-protobuf")
      res.setHeader("cache-control", "no-store")
      res.end(res.statusCode === 200 ? t.bytes : undefined)
      return
    }
  } catch (e) {
    res.statusCode = 500
    res.end(String(e))
    return
  }
  if (next) return next()
  res.statusCode = 404
  res.end("not found: /<dataset>/<source>.json or /<dataset>/<source>/<z>/<x>/<y>.pbf")
}
