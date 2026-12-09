/**
 * The tile maker: pure, synchronous, the same code on the main thread, in a
 * worker and on a server. GeoJSON in, Mapbox Vector Tiles out, with the
 * tier deciding how much of the style's work is done here:
 *
 * | tier        | properties in the tile                         | clusters |
 * |-------------|------------------------------------------------|----------|
 * | `raw`       | the source's fields, as given                  | no       |
 * | `derived`   | + named derivations (`__load`)                  | yes      |
 * | `prestyled` | only fields the client reads + baked `__p_*`    | yes      |
 *
 * Each (tier, tileset) is indexed once, on first use (geojson-vt, and its
 * supercluster for clustered points); tiles are cut from the index.
 */
import { type GeoJSONVTFeature, GeoJSONVT } from "@maplibre/geojson-vt"
import { fromGeojsonVt } from "@maplibre/vt-pbf"
import { Split } from "@stagemap/style"
import type * as Cluster from "./Cluster.ts"
import type { Tier, Tile } from "./TileService.ts"

export interface Feature {
  readonly geometry: { readonly type: string; readonly coordinates: unknown }
  /** Any object: interfaces without an index signature (a Schema's Type) are fine. */
  readonly properties: object
}

export interface Config {
  /** Features per source id. */
  readonly data: Readonly<Record<string, ReadonlyArray<Feature>>>
  /**
   * What to compute per tier. `derived`: a `Split` with placement `"client"`
   * (only its named derivations are used); `prestyled`: placement `"server"`.
   */
  readonly plans: { readonly derived: Split.Plan; readonly prestyled: Split.Plan }
  readonly clusters?: ReadonlyArray<Cluster.Spec>
  /** Deepest zoom with full detail; MapLibre overzooms past it. Default 14. */
  readonly maxZoom?: number
}

export interface Tiler {
  readonly tilesets: ReadonlyArray<string>
  /** Tile layer names a tileset carries (its source, plus its clusters). */
  readonly layersOf: (tileset: string) => ReadonlyArray<string>
  readonly getTile: (request: { readonly source: string; readonly z: number; readonly x: number; readonly y: number; readonly tier: Tier }) => Tile
  /** Build a tier's index ahead of the first request. Returns the time it took (0 if already built). */
  readonly warm: (tier: Tier, tileset?: string) => number
}

type Tags = Record<string, string | number | boolean>

interface Index {
  /** The index to cut a tile at zoom z from. */
  readonly at: (z: number) => GeoJSONVT
  /** Which tile layer a feature goes to, and its final properties. */
  readonly emit: (tags: Record<string, unknown>) => readonly [string, Tags]
}

const clean = (p: Readonly<Record<string, unknown>>, only?: ReadonlySet<string>): Tags => {
  const out: Tags = {}
  for (const k in p) {
    const v = p[k]
    if (only && !only.has(k)) continue
    if (typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) out[k] = v
  }
  return out
}

const combine: Record<Cluster.Aggregate, (a: number, b: number) => number> = {
  sum: (a, b) => a + b,
  min: Math.min,
  max: Math.max
}

export const make = (config: Config): Tiler => {
  const maxZoom = config.maxZoom ?? 14
  const clusters = config.clusters ?? []
  const indexes = new Map<string, Index>()

  const build = (tier: Tier, tileset: string): Index => {
    const features = config.data[tileset]
    if (!features) throw new Error(`no tileset "${tileset}" (have: ${Object.keys(config.data).join(", ")})`)
    const cluster = tier === "raw" ? undefined : clusters.find((c) => c.of === tileset)
    const planFor = (id: string) => (tier === "raw" ? undefined : config.plans[tier].sources[id])
    const bakerFor = (id: string) => {
      const p = planFor(id)
      return p ? Split.baker(p) : () => ({})
    }
    /** For prestyled: what the client reads (kept raw fields, derived and baked properties). */
    const readSet = (id: string): ReadonlySet<string> | undefined => {
      const p = planFor(id)
      if (tier !== "prestyled" || !p) return undefined
      return new Set([...p.keep, ...p.derive.map((d) => d.property), ...p.bake.map((b) => b.property)])
    }

    const bake = bakerFor(tileset)
    const reads = readSet(tileset)
    // Clustering reads the aggregated fields, so they stay in the index even when the client doesn't read them.
    const indexed = reads && cluster ? new Set([...reads, ...Object.keys(cluster.aggregates)]) : reads
    const prepared = features.map((f) => {
      const p = f.properties as Readonly<Record<string, unknown>>
      return {
        type: "Feature" as const,
        geometry: f.geometry as GeoJSON.Geometry,
        properties: tier === "raw" ? p : { ...(indexed ? clean(p, indexed) : p), ...bake(p) }
      }
    })

    const aggregates = Object.entries(cluster?.aggregates ?? {})
    const collection = { type: "FeatureCollection" as const, features: prepared }
    const plain = new GeoJSONVT(collection, { maxZoom, indexMaxZoom: 5 })
    // Supercluster tiles carry a wide buffer (radius / extent) of neighbouring points, so above the
    // cluster zoom range the plain index is used: every tier then draws the same points there.
    const clustered = cluster && new GeoJSONVT(collection, {
      maxZoom,
      cluster: true,
      clusterOptions: {
        radius: cluster.radius,
        maxZoom: cluster.maxZoom,
        minPoints: cluster.minPoints,
        map: (p) => Object.fromEntries(aggregates.map(([k]) => [k, Number(p?.[k] ?? 0)])),
        reduce: (acc, p) => {
          for (const [k, op] of aggregates) acc[k] = combine[op](acc[k] as number, p[k] as number)
        }
      }
    })

    const clusterBake = cluster ? bakerFor(cluster.id) : undefined
    const clusterReads = cluster ? readSet(cluster.id) : undefined
    const pointOut = indexed !== reads ? reads : undefined
    return {
      at: (z) => (clustered && z <= cluster.maxZoom ? clustered : plain),
      emit: (tags) => {
        if (cluster && tags.cluster === true) {
          const base: Record<string, unknown> = { id: `c${String(tags.cluster_id)}`, count: tags.point_count }
          for (const [k] of aggregates) base[k] = tags[k]
          return [cluster.id, { ...clean(base, clusterReads), ...clean(clusterBake!(base)) }]
        }
        return [tileset, clean(tags, pointOut)]
      }
    }
  }

  const index = (tier: Tier, tileset: string) => {
    const key = `${tier}/${tileset}`
    let i = indexes.get(key)
    if (!i) indexes.set(key, i = build(tier, tileset))
    return i
  }

  return {
    tilesets: Object.keys(config.data),
    layersOf: (tileset) => [tileset, ...clusters.filter((c) => c.of === tileset).map((c) => c.id)],
    warm: (tier, tileset) => {
      const t0 = performance.now()
      for (const id of tileset ? [tileset] : Object.keys(config.data)) index(tier, id)
      return performance.now() - t0
    },
    getTile: ({ source, z, x, y, tier }) => {
      const i = index(tier, source)
      const t0 = performance.now()
      const tile = i.at(z).getTile(z, x, y)
      const layers: Record<string, Array<GeoJSONVTFeature>> = {}
      for (const f of tile?.features ?? []) {
        const [layer, tags] = i.emit(f.tags ?? {})
        ;(layers[layer] ??= []).push({ ...f, tags } as GeoJSONVTFeature)
      }
      const bytes = fromGeojsonVt(
        Object.fromEntries(Object.entries(layers).map(([k, features]) => [k, { features }])),
        { version: 2, extent: 4096 }
      )
      return {
        bytes,
        layers: Object.fromEntries(Object.entries(layers).map(([k, v]) => [k, v.length])),
        ms: performance.now() - t0
      }
    }
  }
}
