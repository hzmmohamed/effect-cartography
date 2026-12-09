/**
 * A `pocketjs` target for the staged style: circle and line layers lowered to
 * what PocketJS's core retains, which is a tree of boxes and a baked style
 * table. Each dependency tier lands where the core changes at that rate:
 *
 *   static, theme     → props of a style-table record (`styles.bin`), baked
 *   feature:<source>  → evaluated here, once: the record a node points at, and its box
 *   status:<source>   → the record's `focus:` / `active:` variant blocks; the core
 *                       switches and tweens them itself (`setFocus`, `setActive`)
 *   state             → features grouped by the fields a `visibleWhen` compares with
 *                       state; a change is one `display` write per group that flips
 *   zoom              → no home in the core. Sampled at an integer level and baked;
 *                       between levels one transform scales the whole world, so a
 *                       size follows 2^(z − level) instead of its curve (`report.zoom`)
 *
 * Nothing here touches the core: the result is data (`Plan`), and `Scene.ts`
 * applies it. That is the same cut as `Split`: a plan made where the features
 * are, applied where the pixels are.
 */
import { Evaluate, type Layer as L, type Theme } from "@stagemap/style"
import * as Color from "../../../packages/style/src/internal/color.ts"
import { deps, type Node, walk } from "../../../packages/style/src/internal/node.ts"
import type { Spec, StyleProp, StyleRecord } from "../lib/core.ts"

type Layer = L.Layer
type Palette = Theme.Palette

export interface Feature {
  readonly geometry:
    | { readonly type: "Point"; readonly coordinates: readonly [number, number] }
    | { readonly type: "LineString"; readonly coordinates: ReadonlyArray<readonly [number, number]> }
  readonly properties: Readonly<Record<string, unknown>>
}

export interface PlanNode {
  readonly style: number
  /** Top-left of the box in level pixels, relative to `Plan.origin`. */
  readonly x: number
  readonly y: number
  /** Set when the box size is the node's own (a line segment's length), not the record's. */
  readonly w: number | undefined
  readonly rotate: number
  /** `${source}/${id}` when the node can be picked or given a status. */
  readonly feature: string | undefined
}

export interface Group {
  readonly layer: string
  /** The values of the fields `visibleWhen` reads: every node in the group shows or hides together. */
  readonly key: string
  readonly properties: Readonly<Record<string, unknown>>
  readonly visibleWhen: Node | undefined
  readonly nodes: ReadonlyArray<PlanNode>
}

export interface Placement {
  readonly layer: string
  readonly property: string
  readonly reads: ReadonlyArray<string>
  readonly lands: string
}

export interface Plan {
  readonly level: number
  /** Level pixels of the point every box is relative to. */
  readonly origin: readonly [number, number]
  readonly records: ReadonlyArray<StyleRecord>
  /** `styles.bin`, as PocketJS's own encoder writes it. */
  readonly table: Uint8Array
  readonly groups: ReadonlyArray<Group>
  readonly report: {
    readonly placements: ReadonlyArray<Placement>
    readonly records: number
    readonly tableBytes: number
    readonly nodes: number
    readonly groups: number
    /** Expression evaluations done here so the device does none. */
    readonly evaluations: number
    /** Worst relative size error inside [level, level + 1) from scaling instead of following the curve. */
    readonly zoom: ReadonlyArray<{ readonly layer: string; readonly property: string; readonly worst: number; readonly at: number }>
  }
}

/** Fixed records every plan starts with. */
export const RECORD = { background: 0, world: 1, group: 2, first: 3 } as const

export interface Options {
  readonly level: number
  readonly center: readonly [number, number]
  readonly palette: Palette
  readonly width: number
  readonly height: number
  /** Which status tag each native variant stands for. The initial tag is the base. */
  readonly variants?: { readonly focus?: string; readonly active?: string }
  /** Circle radii are rounded to this many pixels so features share records. */
  readonly radiusStep?: number
  readonly transitionMs?: number
}

export const levelPixels = (lng: number, lat: number, level: number): [number, number] => {
  const size = 256 * 2 ** level
  return [
    ((lng + 180) / 360) * size,
    ((180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / 360) * size
  ]
}

const statusOf = (layer: Layer): { name: string; initial: string } | undefined => {
  let found: { name: string; initial: string } | undefined
  for (const n of Object.values(layer.paint)) {
    walk(n, (m) => {
      if (m._tag === "Status") found = { name: m.status.name, initial: m.status.initial }
    })
  }
  return found
}

const fieldsOf = (n: Node | undefined): ReadonlyArray<string> => {
  const out = new Set<string>()
  if (n) walk(n, (m) => (m._tag === "Get" || m._tag === "Derived") && out.add(m.field))
  return [...out].sort()
}

const landing = (reads: ReadonlySet<string>): string => {
  const parts: Array<string> = []
  if (reads.size === 0) parts.push("record prop (baked; theme re-bakes the table)")
  for (const r of reads) {
    if (r.startsWith("feature:")) parts.push("evaluated at lowering → which record, which box")
    else if (r.startsWith("status:")) parts.push("focus:/active: variant block, switched by the core")
    else if (r === "state") parts.push("group `display`, one write per group that flips")
    else if (r === "zoom") parts.push("sampled at the level; the world transform scales it in between")
  }
  return parts.join(" + ")
}

export const lower = (
  spec: Spec,
  layers: ReadonlyArray<Layer>,
  data: Readonly<Record<string, ReadonlyArray<Feature>>>,
  options: Options
): Plan => {
  const { PROP, ENUMS } = spec
  const { level, palette } = options
  const step = options.radiusStep ?? 0.25
  const origin = levelPixels(options.center[0], options.center[1], level)
  const px = (n: number): StyleProp["value"] => spec.f32Bits(n)
  const color = (c: unknown): number => {
    const [r, g, b, a] = Color.parse(String(c))
    return spec.abgr(Math.round(r), Math.round(g), Math.round(b), Math.round(a * 255))
  }
  const absolute = { prop: PROP.posType!, value: ENUMS.PosType!.Absolute! }
  const transition = { mask: 0xffffffff, durMs: options.transitionMs ?? 120, delayMs: 0, easing: ENUMS.Easing!.EaseOut! }

  const records: Array<StyleRecord> = [
    { base: [{ prop: PROP.width!, value: px(options.width) }, { prop: PROP.height!, value: px(options.height) }, { prop: PROP.overflow!, value: ENUMS.Overflow!.Hidden! }] },
    { base: [absolute, { prop: PROP.width!, value: px(1) }, { prop: PROP.height!, value: px(1) }, { prop: PROP.originX!, value: px(-0.5) }, { prop: PROP.originY!, value: px(-0.5) }] },
    { base: [absolute, { prop: PROP.width!, value: px(1) }, { prop: PROP.height!, value: px(1) }] }
  ]
  const recordIds = new Map<string, number>()
  const intern = (record: StyleRecord): number => {
    const key = JSON.stringify(record)
    let id = recordIds.get(key)
    if (id === undefined) {
      id = records.length
      records.push(record)
      recordIds.set(key, id)
    }
    return id
  }

  const groups: Array<Group> = []
  const placements: Array<Placement> = []
  const zoom: Array<Plan["report"]["zoom"][number]> = []
  let evaluations = 0

  for (const layer of layers) {
    if (layer.type === "background") {
      records[RECORD.background]!.base!.push({ prop: PROP.bgColor!, value: color(Evaluate.node(layer.paint["background-color"]!, { palette })) })
      placements.push({ layer: layer.id, property: "background-color", reads: [], lands: landing(new Set()) })
      continue
    }
    if (layer.type !== "circle" && layer.type !== "line") continue
    const features = data[layer.source!.id] ?? []
    const status = statusOf(layer)
    const tags = status
      ? [status.initial, options.variants?.focus, options.variants?.active] as const
      : [undefined, undefined, undefined] as const
    const value = (property: string, properties: Feature["properties"], tag: string | undefined, z = level): unknown => {
      evaluations++
      return Evaluate.node(layer.paint[property]!, { zoom: z, properties, palette, ...(status && tag ? { status: { [status.name]: tag } } : {}) })
    }
    for (const [property, node] of Object.entries(layer.paint)) {
      const reads = deps(node)
      placements.push({ layer: layer.id, property, reads: [...reads], lands: landing(reads) })
      if (reads.has("zoom") && typeof value(property, features[0]?.properties ?? {}, tags[0]) === "number" && features[0]) {
        // What the device shows between levels is v(level) · 2^(z − level); the style asks for v(z).
        let worst = 0
        let at = level
        for (let z = level; z < level + 1; z += 0.05) {
          const shown = (value(property, features[0].properties, tags[0]) as number) * 2 ** (z - level)
          const wanted = value(property, features[0].properties, tags[0], z) as number
          const error = Math.abs(shown / wanted - 1)
          if (error > worst) [worst, at] = [error, z]
        }
        zoom.push({ layer: layer.id, property, worst, at })
      }
    }
    if (layer.visibleWhen) {
      placements.push({ layer: layer.id, property: "visibleWhen", reads: [...deps(layer.visibleWhen)], lands: landing(deps(layer.visibleWhen)) })
    }

    const classFields = fieldsOf(layer.visibleWhen)
    const byClass = new Map<string, { properties: Feature["properties"]; nodes: Array<PlanNode> }>()
    const groupFor = (properties: Feature["properties"]) => {
      const key = classFields.map((f) => String(properties[f])).join("|")
      let g = byClass.get(key)
      if (!g) byClass.set(key, g = { properties, nodes: [] })
      return g
    }
    const idField = layer.source!.idField

    for (const ft of features) {
      const p = ft.properties
      const feature = `${layer.source!.id}/${String(p[idField])}`
      if (layer.type === "circle" && ft.geometry.type === "Point") {
        const at = (tag: string | undefined) => ({
          r: Math.max(step, Math.round((value("circle-radius", p, tag) as number) / step) * step),
          sw: "circle-stroke-width" in layer.paint ? value("circle-stroke-width", p, tag) as number : 0,
          fill: color(value("circle-color", p, tag)),
          stroke: "circle-stroke-color" in layer.paint ? color(value("circle-stroke-color", p, tag)) : 0
        })
        const base = at(tags[0])
        // MapLibre strokes outside the radius; PocketJS draws borders inset. The box takes both.
        const outer = base.r + base.sw
        const variant = (tag: string | undefined): Array<StyleProp> | undefined => {
          if (!tag) return undefined
          const v = at(tag)
          const scale = (v.r + v.sw) / outer
          const props: Array<StyleProp> = []
          if (v.fill !== base.fill) props.push({ prop: PROP.bgColor!, value: v.fill })
          if (v.stroke !== base.stroke) props.push({ prop: PROP.borderColor!, value: v.stroke })
          if (scale !== 1) props.push({ prop: PROP.scale!, value: px(scale) })
          if (v.sw / scale !== base.sw) props.push({ prop: PROP.borderWidth!, value: px(v.sw / scale) })
          return props
        }
        const record: StyleRecord = {
          base: [
            absolute,
            { prop: PROP.width!, value: px(outer * 2) },
            { prop: PROP.height!, value: px(outer * 2) },
            { prop: PROP.radius!, value: px(outer) },
            { prop: PROP.bgColor!, value: base.fill },
            { prop: PROP.borderColor!, value: base.stroke },
            { prop: PROP.borderWidth!, value: px(base.sw) }
          ]
        }
        const focus = variant(tags[1])
        const active = variant(tags[2])
        if (focus) record.focus = focus
        if (active) record.active = active
        if (focus || active) record.transition = transition
        const [x, y] = levelPixels(ft.geometry.coordinates[0], ft.geometry.coordinates[1], level)
        groupFor(p).nodes.push({ style: intern(record), x: x - origin[0] - outer, y: y - origin[1] - outer, w: undefined, rotate: 0, feature })
      } else if (layer.type === "line" && ft.geometry.type === "LineString") {
        const width = value("line-width", p, tags[0]) as number
        const record = intern({
          base: [absolute, { prop: PROP.height!, value: px(width) }, { prop: PROP.radius!, value: px(width / 2) }, { prop: PROP.bgColor!, value: color(value("line-color", p, tags[0])) }, { prop: PROP.hitPass!, value: 1 }]
        })
        const points = ft.geometry.coordinates.map(([lng, lat]) => levelPixels(lng, lat, level))
        const g = groupFor(p)
        for (let i = 1; i < points.length; i++) {
          const [ax, ay] = points[i - 1]!
          const [bx, by] = points[i]!
          const length = Math.hypot(bx - ax, by - ay)
          // One rounded box per segment, as long as the segment plus a cap at each end, turned about its centre.
          g.nodes.push({
            style: record,
            x: (ax + bx) / 2 - origin[0] - (length + width) / 2,
            y: (ay + by) / 2 - origin[1] - width / 2,
            w: length + width,
            rotate: (Math.atan2(by - ay, bx - ax) * 180) / Math.PI,
            feature: undefined
          })
        }
      }
    }
    for (const [key, g] of byClass) groups.push({ layer: layer.id, key, properties: g.properties, visibleWhen: layer.visibleWhen, nodes: g.nodes })
  }

  const table = spec.encodeStyleTable(records)
  return {
    level,
    origin,
    records,
    table,
    groups,
    report: {
      placements,
      records: records.length,
      tableBytes: table.length,
      nodes: groups.reduce((n, g) => n + g.nodes.length, 0),
      groups: groups.length,
      evaluations,
      zoom
    }
  }
}
