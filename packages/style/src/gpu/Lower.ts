/**
 * `Layer` → binding plan: every subtree of every property is bound at the
 * rate its dependency tier changes (see `Ir.ts` for the table).
 *
 * The cut is Split's: a maximal subtree that reads only feature data
 * (`Split.featureOnly`) is evaluated once per feature on the CPU and becomes
 * a vertex attribute. A static subtree folds to a constant, unless it reads
 * the theme (`Split.themed`), in which case it becomes one vec4 uniform per
 * distinct expression, so `darken(theme("accent"), 0.35)` is one uniform and
 * a theme switch never touches a buffer. A feature-tier subtree that picks
 * between themed colours (`when(load > 1, theme("warning"), modeColor(mode))`)
 * becomes an attribute holding the index of its output, and a table of those
 * colours as constants and theme uniforms. What remains reads zoom, state or
 * status, and runs in the shader.
 *
 * Anything without a shader form above the feature tier (string building,
 * colour equality, a property the renderer lacks) throws `Unsupported`; the
 * compiler then keeps the layer in MapLibre and says why.
 */
import * as Evaluate from "../Evaluate.ts"
import { deps, type Node, walk } from "../internal/node.ts"
import { type Layer, readableName } from "../Layer.ts"
import { describe, featureOnly, themed } from "../Split.ts"
import type { Status } from "../Status.ts"
import { Dictionary, encode, rgba } from "./Encode.ts"
import { type Ir, type Op, type Ty, tyOf } from "./Ir.ts"
import { show } from "./Show.ts"

export class Unsupported extends Error {}

/** How a binding is fed, in the words of the report. */
export type Rate =
  | "constant"
  | "zoom uniform"
  | "attribute"
  | "state uniform"
  | "theme uniform"
  | "status texel"
  /** a feature-only `filter`/`visibleWhen` part, checked once per feature at upload */
  | "upload filter"

export interface BindingRow {
  /** Readable property name, or `visibleWhen` / `filter`. */
  readonly property: string
  /** The subtree, as text. */
  readonly expression: string
  readonly rate: Rate
  /** The GLSL name it is read through (`a_f0`, `u_state0`, …), or the literal. */
  readonly binding: string
}

export interface AttributeSpec {
  readonly name: string
  /** `color`: four floats per feature; otherwise one. A table index is `num`. */
  readonly ty: Ty
  /** The feature-tier subtree evaluated per feature. For a table, its outputs are entry indexes. */
  readonly node: Node
  readonly label: string
}

export interface StateSlot {
  readonly uniform: string
  readonly key: string
  readonly initial: unknown
}

export interface ThemeSlot {
  readonly uniform: string
  /** A static themed expression: evaluated against the palette on every theme change. */
  readonly node: Node
  readonly label: string
}

export interface StatusChannel {
  readonly name: string
  readonly tags: ReadonlyArray<string>
  readonly initial: string
}

export type LayerKind = "circle" | "line"

/** The properties each kind draws, with their defaults (MapLibre's). */
export const properties: Readonly<Record<LayerKind, Readonly<Record<string, { readonly ty: Ty; readonly fallback: unknown }>>>> = {
  circle: {
    "circle-radius": { ty: "num", fallback: 5 },
    "circle-color": { ty: "color", fallback: "#000000" },
    "circle-opacity": { ty: "num", fallback: 1 },
    "circle-blur": { ty: "num", fallback: 0 },
    "circle-stroke-width": { ty: "num", fallback: 0 },
    "circle-stroke-color": { ty: "color", fallback: "#000000" },
    "circle-stroke-opacity": { ty: "num", fallback: 1 }
  },
  line: {
    "line-color": { ty: "color", fallback: "#000000" },
    "line-width": { ty: "num", fallback: 1 },
    "line-opacity": { ty: "num", fallback: 1 },
    "line-blur": { ty: "num", fallback: 0 }
  }
}

export interface Lowered {
  readonly id: string
  readonly kind: LayerKind
  readonly source: string
  readonly idField: string
  /** MapLibre property name → its shader expression. Every property of `properties[kind]` is present. */
  readonly props: Readonly<Record<string, Ir>>
  /** `visibleWhen` and `filter` parts that read zoom, state or status. */
  readonly visible: Ir
  /** `visibleWhen` and `filter` parts that read only feature data: features failing it are not uploaded. */
  readonly upload: Node | undefined
  readonly attributes: ReadonlyArray<AttributeSpec>
  readonly state: ReadonlyArray<StateSlot>
  readonly theme: ReadonlyArray<ThemeSlot>
  readonly status: ReadonlyArray<StatusChannel>
  /** The compile-time dictionary: literals and status tags. */
  readonly dictionary: ReadonlyArray<readonly [string, number]>
  readonly cap: "round" | "butt" | "square"
  readonly minzoom: number | undefined
  readonly maxzoom: number | undefined
  readonly bindings: ReadonlyArray<BindingRow>
}

const MAX_STATUSES = 4 // one RGBA8UI texel per feature

const sameSource = (n: Node, source: string) =>
  walk(n, (m) => {
    if ((m._tag === "Get" || m._tag === "Derived" || m._tag === "Status") && m.source !== source) {
      throw new Unsupported(`reads source "${m.source}" but the layer draws "${source}"`)
    }
  })

/** A themed or constant output leaf of a feature-tier subtree, for a colour table. */
const tabulate = (n: Node, entries: Array<Node>, keys: Array<string>): Node | undefined => {
  if (deps(n).size === 0) {
    const key = themed(n) ? describe(n) : JSON.stringify(Evaluate.node(n, {}))
    let i = keys.indexOf(key)
    if (i < 0) {
      i = keys.length
      keys.push(key)
      entries.push(n)
    }
    return { _tag: "Lit", value: i }
  }
  const out = (m: Node) => tabulate(m, entries, keys)
  switch (n._tag) {
    case "Case": {
      const branches: Array<readonly [Node, Node]> = []
      for (const [c, o] of n.branches) {
        const t = out(o)
        if (!t) return undefined
        branches.push([c, t])
      }
      const fallback = out(n.fallback)
      return fallback && { ...n, branches, fallback }
    }
    case "Match": {
      const cases: Array<readonly [string | number, Node]> = []
      for (const [k, o] of n.cases) {
        const t = out(o)
        if (!t) return undefined
        cases.push([k, t])
      }
      const fallback = out(n.fallback)
      return fallback && { ...n, cases, fallback }
    }
    case "Curve": {
      if (n.kind !== "step") return undefined
      const base = out(n.base!)
      const stops: Array<readonly [number, Node]> = []
      for (const [z, o] of n.stops) {
        const t = out(o)
        if (!t) return undefined
        stops.push([z, t])
      }
      return base && { ...n, base, stops }
    }
    default:
      return undefined // a colour read from the data next to a themed one: cut lower down
  }
}

export const lower = (layer: Layer<string>): Lowered => {
  if (layer.type !== "circle" && layer.type !== "line") {
    throw new Unsupported(`${layer.type} layers stay in MapLibre (the gpu target draws circles and lines)`)
  }
  const kind: LayerKind = layer.type
  const src = layer.source
  if (!src) throw new Unsupported("no source")
  const want = kind === "circle" ? "Point" : "LineString"
  if (src.geometry !== want) throw new Unsupported(`a ${kind} layer on a ${src.geometry} source`)
  for (const key of Object.keys(layer.paint)) {
    if (!(key in properties[kind])) {
      throw new Unsupported(`${readableName(layer.type, key)} has no gpu form yet`)
    }
  }
  let cap: Lowered["cap"] = "butt"
  for (const [key, n] of Object.entries(layer.layout)) {
    const value = n._tag === "Lit" ? n.value : undefined
    if (key === "line-cap" && (value === "round" || value === "butt" || value === "square")) cap = value
    else if (key === "line-join" && value === "round") continue
    else if (key === "line-join") {
      throw new Unsupported(`join "${String(value)}": the gpu line renderer only draws round joins`)
    } else throw new Unsupported(`${readableName(layer.type, key)} has no gpu form yet`)
  }
  if (kind === "line" && layer.layout["line-join"] === undefined) {
    throw new Unsupported(`join defaults to "miter"; the gpu line renderer only draws round joins (set join: "round")`)
  }

  const dict = new Dictionary()
  const attributes: Array<AttributeSpec> = []
  const attrKeys: Array<string> = []
  const state: Array<StateSlot> = []
  const theme: Array<ThemeSlot> = []
  const themeKeys: Array<string> = []
  const status: Array<StatusChannel & { readonly codes: ReadonlyArray<number> }> = []
  const bindings: Array<BindingRow> = []
  let where = ""
  const row = (n: Node | string, rate: Rate, binding: string) => {
    const expression = typeof n === "string" ? n : show(n)
    if (!bindings.some((b) => b.property === where && b.binding === binding && b.expression === expression)) {
      bindings.push({ property: where, expression, rate, binding })
    }
  }

  const themeSlot = (n: Node): Ir => {
    const key = describe(n)
    let slot = themeKeys.indexOf(key)
    if (slot < 0) {
      slot = theme.length
      themeKeys.push(key)
      theme.push({ uniform: `u_theme${slot}`, node: n, label: show(n) })
    }
    row(n, "theme uniform", `u_theme${slot}`)
    return { _tag: "Theme", slot }
  }

  const constant = (value: unknown, ty: Ty): Ir => {
    if (ty === "color") return { _tag: "Const", ty, value: rgba(value) }
    if (ty === "bool") return { _tag: "Const", ty, value: Boolean(value) }
    return { _tag: "Const", ty, value: encode(dict, value) }
  }

  const staticNode = (n: Node, ty: Ty): Ir => {
    if (themed(n)) {
      if (ty !== "color") throw new Unsupported(`a theme colour used as a ${ty === "bool" ? "condition" : "number"}`)
      return themeSlot(n)
    }
    const value = Evaluate.node(n, {})
    const ir = constant(value, ty)
    row(n, "constant", JSON.stringify(value))
    return ir
  }

  const attribute = (n: Node, ty: Ty): Ir | undefined => {
    const add = (node: Node, attrTy: Ty, label: string) => {
      const key = `${attrTy}:${JSON.stringify(node, (_, v) => (typeof v === "function" ? String(v) : v))}`
      let slot = attrKeys.indexOf(key)
      if (slot < 0) {
        slot = attributes.length
        attrKeys.push(key)
        attributes.push({ name: `a_f${slot}`, ty: attrTy, node, label })
      }
      row(label, "attribute", `a_f${slot}`)
      return slot
    }
    if (ty !== "color") return { _tag: "Attr", slot: add(n, ty, show(n)), ty }
    if (!themed(n)) return { _tag: "Attr", slot: add(n, "color", show(n)), ty: "color" }
    const entries: Array<Node> = []
    const indexed = tabulate(n, entries, [])
    if (!indexed) return undefined
    const slot = add(indexed, "num", `${show(n)}  → index into ${entries.length} colours`)
    return { _tag: "Table", slot, entries: entries.map((e) => staticNode(e, "color")) }
  }

  const coerce = (ir: Ir, ty: Ty): Ir => {
    const has = tyOf(ir)
    if (has === ty) return ir
    if (has === "bool" && ty === "num") return { _tag: "Op", op: "b2f", args: [ir] }
    if (has === "num" && ty === "bool") return { _tag: "Op", op: "f2b", args: [ir] }
    throw new Unsupported(`a ${has} where the shader needs a ${ty}`)
  }

  const go = (n: Node, ty: Ty): Ir => {
    const d = deps(n)
    if (d.size === 0) return staticNode(n, ty)
    if (featureOnly(n)) {
      const a = attribute(n, ty)
      if (a) return a
    }
    switch (n._tag) {
      case "Zoom":
        row("zoom", "zoom uniform", "u_zoom")
        return coerce({ _tag: "Zoom" }, ty)
      case "State": {
        let slot = state.findIndex((s) => s.key === n.key.name)
        if (slot < 0) {
          slot = state.length
          state.push({ uniform: `u_state${slot}`, key: n.key.name, initial: n.key.initial })
        }
        row(n, "state uniform", `u_state${slot}`)
        if (ty === "color") throw new Unsupported("a colour read from app state")
        return coerce({ _tag: "State", slot }, ty)
      }
      case "Status": {
        let channel = status.findIndex((s) => s.name === n.status.name)
        if (channel < 0) {
          if (status.length === MAX_STATUSES) throw new Unsupported(`more than ${MAX_STATUSES} statuses on one layer`)
          channel = status.length
          const s: Status<string> = n.status
          status.push({ name: s.name, tags: s.tags, initial: s.initial, codes: s.tags.map((t) => dict.code(t)) })
        }
        row(n, "status texel", `u_status.${"rgba"[channel]}`)
        if (ty === "color") throw new Unsupported("a status used as a colour")
        return coerce({ _tag: "Status", channel, codes: status[channel]!.codes }, ty)
      }
      case "Call":
        return coerce(call(n, ty), ty)
      case "Curve": {
        if (n.kind === "interpolate" && ty === "bool") throw new Unsupported("interpolating booleans")
        return {
          _tag: "Curve",
          kind: n.kind,
          ty,
          input: go(n.input, "num"),
          base: n.base && go(n.base, ty),
          stops: n.stops.map(([z, o]) => [z, go(o, ty)] as const)
        }
      }
      case "Match":
        return {
          _tag: "Match",
          ty,
          input: go(n.input, "num"),
          cases: n.cases.map(([k, o]) => [encode(dict, k), go(o, ty)] as const),
          fallback: go(n.fallback, ty)
        }
      case "Case":
        return {
          _tag: "Case",
          ty,
          branches: n.branches.map(([c, o]) => [go(c, "bool"), go(o, ty)] as const),
          fallback: go(n.fallback, ty)
        }
      default:
        throw new Unsupported(`${n._tag} above the feature tier`)
    }
  }

  const call = (n: Extract<Node, { _tag: "Call" }>, ty: Ty): Ir => {
    const op = (o: Op, argTy: Ty) => ({ _tag: "Op", op: o, args: n.args.map((a) => coerce(go(a, argTy), argTy)) }) as Ir
    if (ty === "color") throw new Unsupported(`"${n.op}" producing a colour`)
    switch (n.op) {
      case "+":
      case "-":
      case "*":
      case "/":
      case "min":
      case "max":
      case "sqrt":
      case ">":
      case "<":
      case "coalesce":
        return op(n.op, "num")
      case "==":
      case "!=":
        return op(n.op, "num")
      case "!":
      case "all":
      case "any":
        return op(n.op, "bool")
      default:
        throw new Unsupported(`"${n.op}" reads ${[...deps(n)].join(", ")}: no shader form (only the feature tier runs it, on the CPU)`)
    }
  }

  const props: Record<string, Ir> = {}
  for (const [key, spec] of Object.entries(properties[kind])) {
    const n = layer.paint[key]
    where = readableName(layer.type, key)
    if (n) sameSource(n, src.id)
    props[key] = n ? go(n, spec.ty) : constant(spec.fallback, spec.ty)
  }

  // Visibility: the feature-only part decides what is uploaded, the rest runs per vertex.
  const upload: Array<Node> = []
  const shader: Array<Ir> = []
  for (const [label, n] of [["filter", layer.filter], ["visibleWhen", layer.visibleWhen]] as const) {
    if (!n) continue
    where = label
    sameSource(n, src.id)
    const parts = n._tag === "Call" && n.op === "all" ? n.args : [n]
    for (const part of parts) {
      if (deps(part).size === 0 || featureOnly(part)) {
        upload.push(part)
        row(part, "upload filter", "features that fail it are not uploaded")
      } else shader.push(go(part, "bool"))
    }
  }
  const visible: Ir = shader.length === 0
    ? { _tag: "Const", ty: "bool", value: true }
    : shader.length === 1
    ? shader[0]!
    : { _tag: "Op", op: "all", args: shader }

  return {
    id: layer.id,
    kind,
    source: src.id,
    idField: src.idField,
    props,
    visible,
    upload: upload.length === 0 ? undefined : upload.length === 1 ? upload[0] : { _tag: "Call", op: "all", args: upload },
    attributes,
    state,
    theme,
    status: status.map(({ codes: _, ...s }) => s),
    dictionary: [...dict.codes],
    cap,
    minzoom: layer.minzoom,
    maxzoom: layer.maxzoom,
    bindings
  }
}
