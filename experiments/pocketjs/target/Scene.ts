/**
 * Applies a `Plan` to PocketJS's core and keeps it up to date. Every method
 * here is what a `Runtime.MapLike` for PocketJS would do, and `core.calls`
 * counts the core operations each one costs.
 */
import { Evaluate, type Theme } from "@stagemap/style"
import { type Core, ROOT } from "../lib/core.ts"
import { levelPixels, type Plan, RECORD } from "./Lower.ts"

export interface Scene {
  readonly plan: Plan
  /** Centre and zoom of the view. Three writes, whatever the feature count. */
  setCamera(lng: number, lat: number, zoom: number): void
  /** App state. One `display` write per group whose visibility flips. */
  setState(state: Readonly<Record<string, unknown>>): void
  /** The one hovered feature (or none): PocketJS's focus. */
  setHovered(feature: string | undefined): void
  /** Selected features: PocketJS's `active:` variant. */
  setSelected(feature: string, on: boolean): void
  /**
   * A plan lowered with another palette: same records, other colours. One
   * `loadStyles`: the core re-resolves every live node against the new table
   * (measured in run.ts against `restyleAll`).
   */
  setTheme(next: Plan): void
  /** Point every node at its record again. Only here to check `setTheme` needs nothing more. */
  restyleAll(): void
  /** The feature the core paints topmost at a screen point. */
  pick(x: number, y: number): string | undefined
  destroy(): void
}

export const build = (core: Core, plan: Plan): Scene => {
  const { ops, spec } = core
  const { PROP, NODE_TYPE, ENUMS } = spec
  let current = plan
  if (!ops.loadStyles(plan.table)) throw new Error("PocketJS refused the style table")

  const background = ops.createNode(NODE_TYPE.view)
  ops.setStyle(background, RECORD.background)
  const world = ops.createNode(NODE_TYPE.view)
  ops.setStyle(world, RECORD.world)

  const featureOf = new Map<number, string>()
  const nodeOf = new Map<string, number>()
  const styled: Array<readonly [number, number]> = []
  const groups = plan.groups.map((g) => {
    const node = ops.createNode(NODE_TYPE.view)
    ops.setStyle(node, RECORD.group)
    for (const n of g.nodes) {
      const id = ops.createNode(NODE_TYPE.view)
      ops.setStyle(id, n.style)
      styled.push([id, n.style])
      ops.setProp(id, PROP.insetL!, n.x)
      ops.setProp(id, PROP.insetT!, n.y)
      if (n.w !== undefined) ops.setProp(id, PROP.width!, n.w)
      if (n.rotate !== 0) ops.setProp(id, PROP.rotate!, n.rotate)
      ops.insertBefore(node, id, 0)
      if (n.feature) {
        featureOf.set(id, n.feature)
        nodeOf.set(n.feature, id)
      }
    }
    ops.insertBefore(world, node, 0)
    return { group: g, node, visible: true }
  })
  // Attached last: the core sees one finished subtree, not a tree growing node by node.
  ops.insertBefore(background, world, 0)
  ops.insertBefore(ROOT, background, 0)

  let hovered: number | undefined

  return {
    get plan() {
      return current
    },
    setCamera: (lng, lat, zoom) => {
      const scale = 2 ** (zoom - plan.level)
      const [x, y] = levelPixels(lng, lat, plan.level)
      ops.setProp(world, PROP.translateX!, core.width / 2 - (x - plan.origin[0]) * scale)
      ops.setProp(world, PROP.translateY!, core.height / 2 - (y - plan.origin[1]) * scale)
      ops.setProp(world, PROP.scale!, scale)
    },
    setState: (state) => {
      for (const g of groups) {
        const visible = g.group.visibleWhen === undefined
          || Boolean(Evaluate.node(g.group.visibleWhen, { properties: g.group.properties, state, zoom: plan.level }))
        if (visible === g.visible) continue
        g.visible = visible
        ops.setProp(g.node, PROP.display!, visible ? ENUMS.Display!.Flex! : ENUMS.Display!.None!)
      }
    },
    setHovered: (feature) => {
      const node = feature === undefined ? undefined : nodeOf.get(feature)
      if (node === hovered) return
      hovered = node
      ops.setFocus(node ?? 0)
    },
    setSelected: (feature, on) => {
      const node = nodeOf.get(feature)
      if (node !== undefined) ops.setActive(node, on)
    },
    setTheme: (next) => {
      if (next.records.length !== current.records.length) throw new Error("a theme must not change the record count")
      current = next
      if (!ops.loadStyles(next.table)) throw new Error("PocketJS refused the style table")
    },
    restyleAll: () => {
      for (const [id, style] of styled) ops.setStyle(id, style)
      ops.setStyle(background, RECORD.background)
    },
    pick: (x, y) => featureOf.get(ops.hitTest(x, y)),
    destroy: () => {
      ops.removeChild(ROOT, background)
      ops.destroyNode(background)
    }
  }
}
