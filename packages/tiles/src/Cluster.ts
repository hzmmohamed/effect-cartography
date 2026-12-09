/**
 * Point clustering where tiles are made. A cluster set is a typed source of
 * its own, so a style reads `cluster.count` and `cluster.riders` like any
 * field, and the split compiler can bake expressions over them too:
 *
 * ```ts
 * const clusters = Cluster.make(stops, "stop-clusters", { aggregates: { riders: "sum" } })
 * Layer.circle("clusters", clusters.source, (c) => ({ radius: Expr.sqrt(c.count) }))
 * ```
 *
 * Clusters travel in the tiles of the points they summarise, as a second tile
 * layer, so they cost no extra request.
 */
import { Source } from "@stagemap/style"
import * as Schema from "effect/Schema"

export type Aggregate = "sum" | "min" | "max"

/** Fields of `P` that hold numbers: the only ones an aggregate can read. */
export type NumericField<P> = { [K in keyof P & string]: P[K] extends number ? K : never }[keyof P & string]

/** Plain data, so it can go to a worker or a server with the plan. */
export interface Spec {
  readonly id: string
  /** The source whose points are clustered. */
  readonly of: string
  /** Cluster radius in pixels at 512 px tiles. */
  readonly radius: number
  /** Above this zoom every point is drawn on its own. */
  readonly maxZoom: number
  readonly minPoints: number
  readonly aggregates: Readonly<Record<string, Aggregate>>
}

export type Properties<Agg> = { readonly id: string; readonly count: number } & { readonly [K in keyof Agg]: number }

export interface Clusters<Id extends string, Agg> {
  readonly source: Source.Source<Id, Properties<Agg>>
  readonly spec: Spec
}

export const make = <
  const Id extends string,
  S extends string,
  P,
  const Agg extends { readonly [K in NumericField<P>]?: Aggregate }
>(
  points: Source.Source<S, P>,
  id: Id,
  options: {
    readonly aggregates: Agg & { readonly [K in Exclude<keyof Agg, NumericField<P>>]: never }
    readonly radius?: number
    readonly maxZoom?: number
    readonly minPoints?: number
  }
): Clusters<Id, Agg> => {
  if (points.geometry !== "Point") throw new Error(`cluster "${id}": only Point sources can be clustered`)
  const aggregates = options.aggregates as Readonly<Record<string, Aggregate>>
  const schema = Schema.Struct({
    id: Schema.String,
    count: Schema.Number,
    ...Object.fromEntries(Object.keys(aggregates).map((k) => [k, Schema.Number]))
  })
  const source = Source.geojson(id, { schema, geometry: "Point", idField: "id" })
  return {
    source: source as unknown as Source.Source<Id, Properties<Agg>>,
    spec: {
      id,
      of: points.id,
      radius: options.radius ?? 50,
      maxZoom: options.maxZoom ?? 13,
      minPoints: options.minPoints ?? 2,
      aggregates
    }
  }
}
