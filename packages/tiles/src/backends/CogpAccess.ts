/**
 * The style decides what a columnar backend reads. For a tile request this
 * works out, from the same layer tree the compiler lowers:
 *
 * - **columns**: the fields read by the layers drawn at that zoom (layer
 *   `minzoom`/`maxzoom`), with derivations expanded to their input fields
 *   (their `input` Schema), the id field, and cluster aggregates where the
 *   tile is clustered. For `prestyled` the client style reads baked
 *   properties instead; those come from the file's baked columns (`baked`) or
 *   from the raw fields the plan's expressions read.
 * - **filter**: the drawn layers' `filter` and `visibleWhen`, lowered with
 *   `Predicate.lower` and OR-ed across layers (a feature must stay if any layer
 *   might draw it). App state is folded in only when `state` is given: that
 *   trades "a state change never refetches" for smaller reads.
 * - **level of detail**: `"tile"` reads the level whose resolution matches
 *   the tile (a thinned sample at low zoom); `"complete"` reads every level;
 *   `"auto"` (the default) reads the tile's level only where every layer
 *   drawn there is listed in `thinnable`, and everything elsewhere. A layer
 *   draws every feature unless it says otherwise, and a cluster layer's
 *   counts and sums need every point, so thinning is opt-in per layer.
 *
 * `Compile`'s `report.fields` is close to the column list but not it: it lists
 * derived names (`load`), not their inputs, and leaves out the id field.
 */
import { Derivation, type Expr, type Split, type Style } from "@stagemap/style"
import type * as Cluster from "../Cluster.ts"
import type { Tier, TileRequest } from "../TileService.ts"
import type { Access, Info } from "./Cogp.ts"
import * as Predicate from "./Predicate.ts"

type Node = Expr.Node
type Layer = Extract<Style.Style<string>["layers"][number], { readonly _tag: "Layer" }>

export type Lod = "tile" | "complete" | "auto"

export interface Options {
  /** The style each tier's client compiles: the full style for `raw`/`derived`, the Split's client style for `prestyled`. */
  readonly styles: Readonly<Record<Tier, Style.Style<string>>>
  /** The Split plans (`prestyled` says what the baked properties are made of). */
  readonly plans: { readonly derived: Split.Plan; readonly prestyled: Split.Plan }
  readonly clusters?: ReadonlyArray<Cluster.Spec>
  /** The file carries the prestyled plan's baked properties as columns `<property>__<tag>`. */
  readonly baked?: { readonly tag: string }
  /** Default `"auto"`. */
  readonly lod?: Lod
  /** Layers that may draw a thinned sample (COGP's grid thinning) instead of every feature. Default: none. */
  readonly thinnable?: ReadonlyArray<string>
  /** Fold app state into filters, for pushdown. Default: don't (filters on state read every row). */
  readonly state?: () => Readonly<Record<string, unknown>>
  /** Derived fields the file stores as columns (`{ load: "__load" }`): filters on them push down too. */
  readonly stored?: Readonly<Record<string, string>>
  /** Lower filters to predicates. Default true. */
  readonly pushdown?: boolean
  /** Restrict columns to what the style reads. Default true; false reads every column. */
  readonly project?: boolean
}

/** Is a layer drawn in a 512-px tile at zoom z (MapLibre shows tile z from zoom z to z + 1)? */
const drawnAt = (layer: Layer, z: number) => (layer.minzoom ?? 0) < z + 1 && (layer.maxzoom ?? 24) > z

const walk = (n: Node, visit: (n: Node) => void): void => {
  visit(n)
  switch (n._tag) {
    case "Call":
      n.args.forEach((a) => walk(a, visit))
      break
    case "ColorOp":
      walk(n.color, visit)
      break
    case "Curve":
      walk(n.input, visit)
      if (n.base) walk(n.base, visit)
      n.stops.forEach(([, o]) => walk(o, visit))
      break
    case "Match":
      walk(n.input, visit)
      n.cases.forEach(([, o]) => walk(o, visit))
      walk(n.fallback, visit)
      break
    case "Case":
      n.branches.forEach(([c, o]) => (walk(c, visit), walk(o, visit)))
      walk(n.fallback, visit)
      break
  }
}

/** Input fields of a named derivation, from its input Schema; undefined for a closure (`Source.derive`). */
export const derivationInputs = (name: string | undefined): ReadonlyArray<string> | undefined => {
  if (!name) return undefined
  const def = Derivation.lookup(name)
  const fields = (def?.input as { readonly fields?: Record<string, unknown> } | undefined)?.fields
  return fields ? Object.keys(fields) : undefined
}

/** Stored fields an expression reads: `Get` fields, and the inputs of the derivations it reads. Closures: `undefined` (read everything). */
export const fieldsOf = (n: Node, out: Set<string>): boolean => {
  let complete = true
  walk(n, (m) => {
    if (m._tag === "Get") out.add(m.field)
    if (m._tag === "Derived") {
      const inputs = derivationInputs(m.name)
      if (inputs) inputs.forEach((f) => out.add(f))
      else complete = false
    }
  })
  return complete
}

const planNode = (n: Split.PlanNode): Node => n as unknown as Node

/** Baked property → column name for a style version (`tag`). */
export const bakedColumn = (property: string, tag: string) => `${property}__${tag}`

/** What the style needs from `source` at zoom `z`, for a tier: before resolving against a file. */
export const plan = (options: Options, request: Pick<TileRequest, "source" | "z" | "tier">) => {
  const { source, z, tier } = request
  const style = options.styles[tier]
  const cluster = tier === "raw" ? undefined : options.clusters?.find((c) => c.of === source && z <= c.maxZoom)
  const layers = style.layers.filter((l): l is Layer => l._tag === "Layer" && l.source?.id === source && drawnAt(l, z))
  const clusterLayers = cluster ? style.layers.filter((l): l is Layer => l._tag === "Layer" && l.source?.id === cluster.id && drawnAt(l, z)) : []
  const columns = new Set<string>()
  let complete = true
  const idField = layers[0]?.source?.idField
  if (idField) columns.add(idField)
  const sourcePlan = tier === "prestyled" ? options.plans.prestyled.sources[source] : undefined
  const bakes = new Map(sourcePlan?.bake.map((b) => [b.property, b]) ?? [])
  const derives = new Map(sourcePlan?.derive.map((d) => [d.property, d]) ?? [])
  const rename: Record<string, string> = {}
  const read = (n: Node) => {
    walk(n, (m) => {
      if (m._tag === "Get" && (bakes.has(m.field) || derives.has(m.field))) {
        if (options.baked) {
          const column = bakedColumn(m.field, options.baked.tag)
          columns.add(column)
          rename[column] = m.field
        } else {
          const bake = bakes.get(m.field)
          if (bake) complete = fieldsOf(planNode(bake.node), columns) && complete
          else derivationInputs(derives.get(m.field)!.name)?.forEach((f) => columns.add(f))
        }
      } else if (m._tag === "Get") columns.add(m.field)
      else if (m._tag === "Derived") complete = fieldsOf(m, columns) && complete
    })
  }
  for (const l of layers) {
    for (const n of [...Object.values(l.paint), ...Object.values(l.layout)]) read(n)
    if (l.filter) read(l.filter)
    if (l.visibleWhen) read(l.visibleWhen)
  }
  // clusters are made from the points in the tile: their aggregates are point fields
  if (cluster && clusterLayers.length) Object.keys(cluster.aggregates).forEach((f) => columns.add(f))
  // the cluster tier's tiler also bakes the stops it keeps unclustered, so keep what the point layers read

  // filter: OR over drawn layers; a layer without one keeps everything
  const dropped: Array<string> = []
  let filter: Predicate.Predicate = Predicate.TRUE
  if (options.pushdown !== false && layers.length && !clusterLayers.length) {
    const state = options.state?.()
    const stored = options.stored ?? {}
    const parts = layers.map((l) => {
      const conds = [l.filter, l.visibleWhen].filter((n): n is Node => n !== undefined)
      if (!conds.length) return Predicate.TRUE
      const node: Node = conds.length === 1 ? conds[0]! : { _tag: "Call", op: "all", args: conds }
      const lowered = Predicate.lower(node, { ...(state ? { state } : {}), stored })
      dropped.push(...lowered.dropped.map((d) => `${l.id}: ${d}`))
      return lowered.predicate
    })
    filter = parts.some((p) => p.op === "true") ? Predicate.TRUE : parts.length === 1 ? parts[0]! : { op: "or", args: parts }
  }
  const lod = options.lod ?? "auto"
  return {
    columns: options.project === false || !complete ? undefined : [...columns].sort(),
    rename,
    filter,
    dropped,
    complete: lod === "complete" ||
      (lod === "auto" && [...layers, ...clusterLayers].some((l) => !(options.thinnable ?? []).includes(l.id) || clusterLayers.includes(l))),
    layers: [...layers, ...clusterLayers].map((l) => l.id)
  }
}

/** `access` for `Cogp.make`, driven by the style. */
export const fromStyle = (options: Options) => (request: TileRequest, info: Info): Access => {
  const p = plan(options, request)
  return {
    ...(p.columns ? { columns: p.columns } : {}),
    ...(Predicate.isTrivial(p.filter) ? {} : { filter: p.filter }),
    ...(Object.keys(p.rename).length ? { rename: p.rename } : {}),
    maxLevel: p.complete ? info.levels.length - 1 : info.levelFor(request.z)
  }
}

/**
 * Plans for a tiler cutting from a file that already carries the prestyled
 * plan's baked properties: nothing is baked again, the baked fields are kept
 * as they are. Cluster sources are untouched (clusters are made per tile).
 */
export const bakedPlans = <P extends { readonly derived: Split.Plan; readonly prestyled: Split.Plan }>(plans: P, clusters: ReadonlyArray<Cluster.Spec> = []): P => {
  const clusterIds = new Set(clusters.map((c) => c.id))
  const sources = Object.fromEntries(Object.entries(plans.prestyled.sources).map(([id, s]) => [
    id,
    clusterIds.has(id) ? s : {
      ...s,
      keep: [...new Set([...s.keep, ...s.bake.map((b) => b.property), ...s.derive.map((d) => d.property)])],
      bake: [],
      derive: []
    }
  ]))
  return { ...plans, prestyled: { ...plans.prestyled, sources } }
}
