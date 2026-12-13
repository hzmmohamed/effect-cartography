/**
 * COGP (Cloud-Optimized GeoParquet, github.com/Kanahiro/cloud-optimized-geoparquet),
 * tiled on the fly. Like FlatGeobuf, the file stays on static hosting and each
 * tile is cut in the page with the same `Tiler` the live server uses, so every
 * tier works. Unlike FlatGeobuf, a COGP file is columnar and has levels of detail:
 *
 * - **levels**: row groups are ordered coarse to fine and `geo.lod` gives the
 *   row-group prefix per level, so a low zoom reads a thinned prefix;
 * - **columns**: only the columns a tile needs are fetched (`access.columns`);
 * - **space**: features are STR-packed within each level, with a bbox covering
 *   column and Page Indexes, so a tile reads only the pages its bbox touches;
 * - **predicates**: `access.filter` (a `Predicate`, lowered from the style) skips
 *   row groups whose min/max statistics can't match, and pages too when the
 *   file has Page Indexes on those columns; matching is exact after the read.
 *
 * What to read is decided per request by `access`, so the style (or anything
 * else) can drive it: `CogpAccess.fromStyle` derives columns, filter and level
 * from the compiler. The backend itself knows nothing about styles.
 *
 * `@cogp/reader` has no attribute-filter option; `read` runs on a per-request
 * view of the reader (`Object.create`) whose row-group candidates and
 * Page Index plan also apply the predicate. That relies on two non-public
 * methods of reader 2.1.x (`candidateRowGroups`, `pageIndexCache.plan`) and is
 * checked on open: if they are missing, filters only apply after the read.
 */
import { type CogpBatch, CogpReader, toGeoJSON } from "@cogp/reader"
import * as Effect from "effect/Effect"
import type * as Cluster from "../Cluster.ts"
import * as Tiler from "../Tiler.ts"
import { tiers as allTiers, type Tier, type Tile, type TileRequest } from "../TileService.ts"
import { BackendError, fetchFailure, make as makeBackend, type TileBackend } from "./Backend.ts"
import { tileBounds } from "./FlatGeobuf.ts"
import * as Predicate from "./Predicate.ts"

/** What one request reads. Every field is optional: the default reads the tile's level, every column, every row. */
export interface Access {
  /** Attribute columns to read (the geometry is always read). Default: every attribute column. */
  readonly columns?: ReadonlyArray<string>
  /** Rows to keep. Pruned with statistics where possible, then checked per row. */
  readonly filter?: Predicate.Predicate
  /**
   * Level of detail to read up to (an index into `info.levels`). Default:
   * `info.levelFor(z)`, the level whose resolution matches the tile's pixels.
   */
  readonly maxLevel?: number
  /** Column → property name in the tile (e.g. a baked column's versioned name → the plan's property). */
  readonly rename?: Readonly<Record<string, string>>
}

/** What a file offers, for `access` to choose from. */
export interface Info {
  readonly url: string
  readonly byteLength: number
  readonly columns: ReadonlyArray<string>
  readonly levels: ReadonlyArray<{ readonly resolution: number; readonly rowGroupEnd: number }>
  /** The finest level whose resolution is at least the tile's pixel size at zoom `z` (512-px tiles, degrees). */
  readonly levelFor: (z: number) => number
}

/** One read, for benchmarks and the page's readout. */
export interface ReadStats {
  readonly request: TileRequest
  readonly level: number
  readonly levels: number
  readonly columns: ReadonlyArray<string>
  readonly filter: string
  /** Row groups in the level prefix whose bbox meets the tile, and how many of those the filter skipped. */
  readonly rowGroups: { readonly candidates: number; readonly skipped: number }
  /** Rows read, and rows kept after the exact filter. */
  readonly rows: number
  readonly kept: number
  readonly readMs: number
  readonly tileMs: number
}

export interface Options {
  readonly name?: string
  /** The file holding a tileset's features for a dataset. */
  readonly url: (r: { readonly dataset: string; readonly source: string }) => string
  /** What the tiler bakes per tier, as for `Tiler.make` (`bakedPlans` when the file carries the baked fields). */
  readonly plans: Tiler.Config["plans"]
  readonly clusters?: ReadonlyArray<Cluster.Spec>
  readonly maxZoom?: number
  /** Content version for cache keys: the data file's version and the plans'. */
  readonly version: string
  /** Margin read around the tile, as a fraction of its width. Default as for FlatGeobuf: 0.25 when clustered, else 1/32. */
  readonly buffer?: number
  readonly fetch?: typeof fetch
  /** Per request: which columns, rows and level to read. */
  readonly access?: (request: TileRequest, info: Info) => Access
  /** Called after each read (not on failure). */
  readonly onRead?: (stats: ReadStats) => void
}

// ── reader internals used for predicate pushdown (reader 2.1.x) ──────────────

interface RowGroupColumn {
  readonly meta_data?: {
    readonly path_in_schema: ReadonlyArray<string>
    readonly statistics?: { readonly min_value?: unknown; readonly max_value?: unknown; readonly null_count?: bigint | number } | null
  } | null
}
interface Internals {
  candidateRowGroups(maxLevel: number, bbox?: unknown): Array<number>
  pageIndexCache: {
    plan(md: unknown, groups: Array<number>, physical: ReadonlyArray<string>, paths: Array<string>, filter: unknown, signal?: AbortSignal): Promise<unknown>
  }
  readonly metadata: { readonly row_groups: ReadonlyArray<{ readonly columns: ReadonlyArray<RowGroupColumn> }> }
}

const hasInternals = (r: CogpReader): boolean => {
  const i = r as unknown as Internals
  return typeof i.candidateRowGroups === "function" && typeof i.pageIndexCache?.plan === "function"
}

/** Min/max/nulls of a top-level column in a row group, from the footer. */
export const rowGroupRange = (rg: { readonly columns: ReadonlyArray<RowGroupColumn> }, field: string): Predicate.Range | undefined => {
  const c = rg.columns.find((c) => c.meta_data?.path_in_schema.length === 1 && c.meta_data.path_in_schema[0] === field)
  const s = c?.meta_data?.statistics
  if (!s) return undefined
  return { min: s.min_value, max: s.max_value, nulls: s.null_count === undefined || Number(s.null_count) > 0 }
}

/**
 * Read through a view of `reader` that also prunes by `filter`: row groups by
 * their statistics, pages by their Page Index (when the file has one for those
 * columns). Returns the batch and how many candidate row groups were skipped.
 */
export const readFiltered = async (
  reader: CogpReader,
  options: Parameters<CogpReader["read"]>[0] & { readonly filter?: Predicate.Predicate }
): Promise<{ readonly batch: CogpBatch; readonly candidates: number; readonly skipped: number }> => {
  const { filter, ...read } = options
  let candidates = 0, skipped = 0
  if (!hasInternals(reader)) return { batch: await reader.read(read), candidates: -1, skipped: 0 }
  const base = reader as unknown as Internals
  const view = Object.create(reader) as Internals
  const pushdown = filter && !Predicate.isTrivial(filter)
  view.candidateRowGroups = (maxLevel, bbox) => {
    const rgs = base.candidateRowGroups.call(view, maxLevel, bbox)
    candidates = rgs.length
    if (!pushdown) return rgs
    const kept = rgs.filter((i) => Predicate.mayMatch(filter, (f) => rowGroupRange(base.metadata.row_groups[i]!, f)))
    skipped = rgs.length - kept.length
    return kept
  }
  if (pushdown) {
    const query = Predicate.toQuery(filter)
    const fields = Predicate.fields(filter)
    const plan = base.pageIndexCache.plan.bind(base.pageIndexCache)
    view.pageIndexCache = {
      plan: (md, groups, physical, paths, bboxFilter, signal) =>
        plan(md, groups, physical, [...paths, ...fields], query ? { $and: [bboxFilter, query] } : bboxFilter, signal)
    }
  }
  const batch = await (view as unknown as CogpReader).read(read)
  return { batch, candidates, skipped }
}

/** Rows of `batch` that pass `filter`, as GeoJSON features with renamed properties. */
export const features = (batch: CogpBatch, filter?: Predicate.Predicate, rename?: Readonly<Record<string, string>>): Array<Tiler.Feature> => {
  const all = toGeoJSON(batch).features as Array<{ geometry: Tiler.Feature["geometry"] | null; properties: Record<string, unknown> }>
  const out: Array<Tiler.Feature> = []
  const renames = rename ? Object.entries(rename) : []
  for (const f of all) {
    if (!f.geometry) continue
    if (filter && !Predicate.isTrivial(filter) && !Predicate.test(filter, (k) => f.properties[k])) continue
    let properties = f.properties
    if (renames.length) {
      properties = { ...properties }
      for (const [from, to] of renames) {
        if (from in properties) properties[to] = properties[from], delete properties[from]
      }
    }
    out.push({ geometry: f.geometry, properties })
  }
  return out
}

/** Degrees per pixel of a 512-px Web Mercator tile at zoom z, at the equator (cogp's default level spacing). */
export const resolutionAt = (z: number) => 360 / (512 * 2 ** z)

export const info = (reader: CogpReader): Info => ({
  url: reader.url,
  byteLength: reader.byteLength,
  columns: reader.columnNames,
  levels: reader.levels.map((l) => ({ resolution: l.resolution, rowGroupEnd: l.row_group_end })),
  levelFor: (z) => reader.selectLevel(resolutionAt(z))
})

/**
 * The file's size from a one-byte range request's `Content-Range` total. The
 * reader's own probe trusts `Content-Length`, which is the compressed size when
 * the host gzips the file (GitHub Pages does, for any extension); range
 * responses are never compressed, so their total is the real size. Undefined
 * when the server ignores `Range`: the reader then probes as it would.
 */
export const byteLengthByRange = async (url: string, fetchImpl: typeof fetch): Promise<number | undefined> => {
  const res = await fetchImpl(url, { headers: { range: "bytes=0-0" }, cache: "no-store" })
  const total = res.status === 206 ? /\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "")?.[1] : undefined
  await res.body?.cancel()
  return total === undefined ? undefined : Number(total)
}

export const make = (options: Options): TileBackend<Tier> => {
  const name = options.name ?? "cogp"
  const fetchImpl = options.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a))
  const readers = new Map<string, Promise<CogpReader>>()
  const open = (url: string) => {
    let r = readers.get(url)
    if (!r) {
      r = byteLengthByRange(url, fetchImpl).then((byteLength) => CogpReader.open(url, { fetch: fetchImpl, ...(byteLength === undefined ? {} : { byteLength }) }))
      readers.set(url, r)
      r.catch(() => readers.delete(url))
    }
    return r
  }

  return makeBackend({
    name,
    storage: "cogp",
    encoding: "mvt",
    tiers: allTiers,
    version: `cogp:${options.version}`,
    make: (request: TileRequest) =>
      Effect.gen(function*() {
        const t0 = performance.now()
        const read = yield* Effect.tryPromise({
          try: async (signal) => {
            const reader = await open(options.url(request))
            const meta = info(reader)
            const access = options.access?.(request, meta) ?? {}
            const missing = (access.columns ?? []).filter((c) => !meta.columns.includes(c))
            if (missing.length) throw new MissingColumns(missing)
            const clustered = request.tier !== "raw" && (options.clusters ?? []).some((c) => c.of === request.source && request.z <= c.maxZoom)
            const buffer = options.buffer ?? (clustered ? 0.25 : 1 / 32)
            const b = tileBounds(request.z, request.x, request.y, buffer)
            const level = Math.min(meta.levels.length - 1, access.maxLevel ?? meta.levelFor(request.z))
            const columns = access.columns && [...new Set([...access.columns, ...(access.filter ? Predicate.fields(access.filter) : [])]), reader.primaryGeometryColumn]
            const { batch, candidates, skipped } = await readFiltered(reader, {
              bbox: [b.minX, b.minY, b.maxX, b.maxY],
              maxLevel: level,
              useOverview: true,
              signal,
              ...(columns ? { columns } : {}),
              ...(access.filter ? { filter: access.filter } : {})
            })
            const kept = features(batch, access.filter, access.rename)
            return { kept, batch, level, levels: meta.levels.length, candidates, skipped, access, columns: columns ?? meta.columns }
          },
          catch: (e) =>
            e instanceof MissingColumns
              ? new BackendError({ backend: name, request, reason: e.message, retryable: false })
              : fetchFailure(name, request, e)
        })
        const readMs = performance.now() - t0
        const tile = yield* Effect.try({
          try: () =>
            Tiler.make({
              data: { [request.source]: read.kept },
              plans: options.plans,
              clusters: options.clusters ?? [],
              maxZoom: options.maxZoom ?? 14
            }).getTile(request),
          catch: (e) => new BackendError({ backend: name, request, reason: e instanceof Error ? e.message : String(e), retryable: false })
        })
        const ms = performance.now() - t0
        options.onRead?.({
          request,
          level: read.level,
          levels: read.levels,
          columns: read.columns,
          filter: read.access.filter ? Predicate.format(read.access.filter) : "true",
          rowGroups: { candidates: read.candidates, skipped: read.skipped },
          rows: read.batch.length,
          kept: read.kept.length,
          readMs,
          tileMs: ms - readMs
        })
        return { ...tile, ms } satisfies Tile
      })
  })
}

class MissingColumns extends Error {
  readonly columns: ReadonlyArray<string>
  constructor(columns: ReadonlyArray<string>) {
    super(`file has no column ${columns.map((c) => `"${c}"`).join(", ")} (baked for another style version?)`)
    this.columns = columns
  }
}
