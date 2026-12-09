/**
 * Question 2: compile a circle layer's expressions to a TypeGPU function.
 *
 * Same tier analysis as `gpu-tiers/Glsl.ts`, different output. Glsl.ts
 * concatenates GLSL text. This emits TypeGPU's own function IR ("tinyest", the
 * tree `unplugin-typegpu` extracts from a `'use gpu'` function) and hands it
 * to `tgpu.fn` with a typed signature:
 *
 *   style(feature: Feature, status: u32) -> Styled
 *
 * Every leaf is a reference to a typed TypeGPU value, not a name in a string:
 *
 *   static            → a literal (`d.f32(1.5)`, `d.vec4f(…)`)
 *   zoom              → `camera.$.zoom`             (uniform, written per frame)
 *   feature:<source>  → `feature.<field>`           (the bridged struct)
 *   status:<source>   → the `status` argument       (one u32 per feature)
 *   state             → `env.$.s_<key>`             (uniform, written per change)
 *   theme token       → `env.$.t_<token>`           (uniform, written per change)
 *
 * TypeGPU then type-checks the tree while it generates code (a `vec4f` mixed
 * with an `f32` is a resolution error naming the function), declares the
 * structs and bindings it reaches, and prints WGSL or, with `@typegpu/gl`'s
 * generator, GLSL ES 3.0, from the same tree.
 *
 * Why not `'use gpu'` TypeScript: the build plugin compiles source text, and
 * an `Expr` is a value built at run time. Why not a WGSL template in
 * `tgpu.fn`: it works, but it is string concatenation again and the GLSL
 * generator cannot translate it. The cost of this choice: the IR and the
 * `__TYPEGPU_META__` registration are the plugin's contract with the runtime
 * (versioned, `v: 1`), not a documented API.
 */
import type { Layer as L, Theme } from "@stagemap/style"
import { d, std, tgpu } from "typegpu"
import * as Color from "../../packages/style/src/internal/color.ts"
import type { Node } from "../../packages/style/src/internal/node.ts"
import type { Bridge } from "./Bridge.ts"

type Palette = Theme.Palette
type Ty = "num" | "color" | "bool" | "enum"

/** tinyest node tags (tinyest's `NodeTypeCatalog`). */
const T = { block: 0, binary: 1, logical: 3, unary: 4, num: 5, call: 6, member: 7, ret: 10, const: 13, object: 104 } as const
type Ast = string | boolean | ReadonlyArray<unknown>

const member = (object: Ast, name: string): Ast => [T.member, object, name]
const call = (fn: Ast, ...args: Array<Ast>): Ast => [T.call, fn, args]
const num = (x: number): Ast => [T.num, String(x)]
const f32 = (x: number): Ast => call(member("d", "f32"), num(x))
const u32 = (x: number): Ast => call(member("d", "u32"), num(x))
const stdCall = (name: string, ...args: Array<Ast>): Ast => call(member("std", name), ...args)
/** `test ? then : otherwise`. Both sides are evaluated; expressions have no side effects. */
const select = (test: Ast, then: Ast, otherwise: Ast): Ast => stdCall("select", otherwise, then, test)
const ident = (s: string) => s.replace(/[^A-Za-z0-9]/g, "_")

/** What the camera writes every frame. `zoom` is the zoom tier. */
export const Camera = d.struct({ matrix: d.mat4x4f, viewport: d.vec2f, zoom: d.f32, pixelRatio: d.f32 }).$name("Camera")

/** What the vertex stage hands the fragment stage; also the compute pass's output row. */
export const Styled = d.struct({
  /** premultiplied, opacity applied */
  color: d.vec4f,
  stroke: d.vec4f,
  radius: d.f32,
  strokeWidth: d.f32,
  visible: d.u32
}).$name("Styled")

export interface StateSlot {
  readonly field: string
  readonly key: string
  readonly kind: "num" | "enum"
  readonly initial: unknown
}

/** Anything with a `.$` that reads as `T` in a shader: a uniform, an accessor, a GL uniform. */
export interface Reads<T> {
  readonly $: T
}

export interface Compiled {
  /** State keys and theme tokens the layer reads: one uniform struct, written on change. */
  readonly Env: d.WgslStruct<Record<string, d.F32 | d.U32 | d.Vec4f>>
  readonly state: ReadonlyArray<StateSlot>
  readonly tokens: ReadonlyArray<keyof Palette & string>
  readonly status: ReadonlyArray<{ readonly name: string; readonly initial: string }>
  /** Struct fields the expressions read: the bridge must have them all. */
  readonly fields: ReadonlyArray<string>
  readonly tiers: Readonly<Record<"constant" | "zoom" | "attribute" | "status" | "state" | "theme", number>>
  readonly code: (value: unknown) => number
  /** The `Env` value for a palette and a set of state values. */
  readonly envValue: (palette: Palette, state: Readonly<Record<string, unknown>>) => Record<string, unknown>
  /** `style(feature, status) -> Styled`, reading the camera and env from the given resources. */
  readonly style: (resources: { readonly camera: Reads<unknown>; readonly env: Reads<unknown> }) => (feature: any, status: number) => d.Infer<typeof Styled>
}

export const compileCircle = (layer: L.Layer, bridge: Bridge<string, any, any>): Compiled => {
  const code = bridge.dictionary.code
  const state = new Map<string, StateSlot>()
  const tokens = new Set<keyof Palette & string>()
  const status = new Map<string, { name: string; initial: string }>()
  const fields = new Set<string>()
  const tiers = { constant: 0, zoom: 0, attribute: 0, status: 0, state: 0, theme: 0 }
  const statements: Array<Ast> = []
  let temps = 0
  /** Name a sub-expression read more than once, so it is evaluated once. */
  const temp = (value: Ast): Ast => {
    if (typeof value === "string") return value
    const name = `t${temps++}`
    statements.push([T.const, name, value])
    return name
  }
  const column = (name: string) => {
    const c = bridge.columns.find((x) => x.name === name)
    if (!c) throw new Error(`layer "${layer.id}" reads "${name}", which the bridge for "${bridge.source.id}" does not carry`)
    return c
  }

  const isStringy = (n: Node): boolean =>
    (n._tag === "Lit" && (typeof n.value === "string" || n.value === null)) || n._tag === "Status" ||
    (n._tag === "State" && typeof n.key.initial !== "number") ||
    ((n._tag === "Get" || n._tag === "Derived") && column(n.field).kind !== "num")

  const go = (n: Node, ty: Ty): Ast => {
    switch (n._tag) {
      case "Lit": {
        tiers.constant++
        if (ty === "color") {
          const [r, g, b, a] = Color.parse(String(n.value))
          return call(member("d", "vec4f"), num(r / 255), num(g / 255), num(b / 255), num(a))
        }
        if (ty === "bool") return Boolean(n.value)
        return ty === "enum" ? u32(code(n.value)) : f32(Number(n.value))
      }
      case "Zoom":
        tiers.zoom++
        return member(member("camera", "$"), "zoom")
      case "Get":
      case "Derived": {
        tiers.attribute++
        const c = column(n.field)
        if ((ty === "num") !== (c.kind === "num")) throw new Error(`field "${n.field}" is ${c.kind} but is read as ${ty}`)
        fields.add(n.field)
        return member("feature", n.field)
      }
      case "State": {
        tiers.state++
        const kind = ty === "enum" ? "enum" : "num"
        const field = `s_${ident(n.key.name)}`
        state.set(field, { field, key: n.key.name, kind, initial: n.key.initial })
        return member(member("env", "$"), field)
      }
      case "Status": {
        tiers.status++
        status.set(n.status.name, { name: n.status.name, initial: n.status.initial })
        for (const tag of n.status.tags) code(tag)
        return "status"
      }
      case "Token":
        tiers.theme++
        tokens.add(n.token as keyof Palette & string)
        return member(member("env", "$"), `t_${ident(n.token)}`)
      case "ColorOp": {
        const c = temp(go(n.color, "color"))
        const rgb = member(c, "xyz")
        const vec4 = (xyz: Ast, a: Ast) => call(member("d", "vec4f"), xyz, a)
        if (n.op === "darken") return vec4(stdCall("mul", rgb, f32(1 - n.amount)), member(c, "w"))
        if (n.op === "lighten") return vec4(stdCall("mix", rgb, call(member("d", "vec3f"), num(1)), f32(n.amount)), member(c, "w"))
        return vec4(rgb, f32(n.amount))
      }
      case "Call": {
        const [a, b] = n.args
        const binary = (op: string, t: Ty): Ast => [T.binary, go(a!, t), op, go(b!, t)]
        switch (n.op) {
          case "+": case "-": case "*": case "/": case ">": case "<":
            return binary(n.op, "num")
          case "min": case "max":
            return stdCall(n.op, go(a!, "num"), go(b!, "num"))
          case "sqrt":
            return stdCall("sqrt", go(a!, "num"))
          case "==": case "!=":
            return binary(n.op === "==" ? "===" : "!==", isStringy(a!) || isStringy(b!) ? "enum" : "num")
          case "!":
            return [T.unary, "!", go(a!, "bool")]
          case "all": case "any":
            return n.args.map((x) => go(x, "bool")).reduce((l, r) => [T.logical, l, n.op === "all" ? "&&" : "||", r])
        }
        throw new Error(`no TypeGPU form for "${n.op}"`)
      }
      case "Curve": {
        const x = temp(go(n.input, "num"))
        if (n.kind === "step") {
          let out = go(n.base!, ty)
          for (const [z, o] of n.stops) out = select([T.binary, x, ">=", f32(z)], go(o, ty), out)
          return out
        }
        let out = go(n.stops[0]![1], ty)
        for (let i = 1; i < n.stops.length; i++) {
          const [z0] = n.stops[i - 1]!
          const [z1, o] = n.stops[i]!
          const t = stdCall("clamp", [T.binary, [T.binary, x, "-", f32(z0)], "/", f32(z1 - z0)], f32(0), f32(1))
          out = stdCall("mix", out, go(o, ty), t)
        }
        return out
      }
      case "Match": {
        const stringy = n.cases.every(([k]) => typeof k === "string")
        const x = temp(go(n.input, stringy ? "enum" : "num"))
        let out = go(n.fallback, ty)
        for (const [k, o] of [...n.cases].reverse()) {
          out = select([T.binary, x, "===", stringy ? u32(code(k)) : f32(Number(k))], go(o, ty), out)
        }
        return out
      }
      case "Case": {
        let out = go(n.fallback, ty)
        for (const [c, o] of [...n.branches].reverse()) out = select(go(c, "bool"), go(o, ty), out)
        return out
      }
    }
  }

  const prop = (name: string, ty: Ty, fallback: Ast) => {
    const n = layer.paint[name]
    return n === undefined ? fallback : go(n, ty)
  }
  const black = call(member("d", "vec4f"), num(0), num(0), num(0), num(1))
  const premultiplied = (c: Ast, opacity: Ast) => {
    const t = temp(c)
    return stdCall("mul", call(member("d", "vec4f"), stdCall("mul", member(t, "xyz"), member(t, "w")), member(t, "w")), opacity)
  }
  const radius = prop("circle-radius", "num", f32(5))
  const color = premultiplied(prop("circle-color", "color", black), prop("circle-opacity", "num", f32(1)))
  const stroke = premultiplied(prop("circle-stroke-color", "color", black), prop("circle-stroke-opacity", "num", f32(1)))
  const strokeWidth = prop("circle-stroke-width", "num", f32(0))
  let visible: Ast = layer.visibleWhen === undefined ? true : go(layer.visibleWhen, "bool")
  if (layer.filter !== undefined) visible = [T.logical, visible, "&&", go(layer.filter, "bool")]
  const body: Ast = [T.block, [
    ...statements,
    [T.ret, call("Styled", [T.object, { color, stroke, radius, strokeWidth, visible: stdCall("select", u32(0), u32(1), visible) }])]
  ]]

  const stateSlots = [...state.values()]
  const tokenList = [...tokens]
  const Env = d.struct({
    // a uniform struct can't be empty
    ...(stateSlots.length + tokenList.length === 0 ? { unused: d.f32 } : {}),
    ...Object.fromEntries(tokenList.map((t) => [`t_${ident(t)}`, d.vec4f])),
    ...Object.fromEntries(stateSlots.map((s) => [s.field, s.kind === "enum" ? d.u32 : d.f32]))
  }).$name("Env") as Compiled["Env"]

  return {
    Env,
    state: stateSlots,
    tokens: tokenList,
    status: [...status.values()],
    fields: [...fields],
    tiers,
    code,
    envValue: (palette, values) => ({
      ...(stateSlots.length + tokenList.length === 0 ? { unused: 0 } : {}),
      ...Object.fromEntries(tokenList.map((t) => {
        const [r, g, b, a] = Color.parse(palette[t])
        return [`t_${ident(t)}`, d.vec4f(r / 255, g / 255, b / 255, a)]
      })),
      ...Object.fromEntries(stateSlots.map((s) => {
        const v = s.key in values ? values[s.key] : s.initial
        return [s.field, s.kind === "enum" ? code(v) : Number(v)]
      }))
    }),
    style: ({ camera, env }) => {
      // The function TypeGPU sees: no JavaScript body, only the IR and what its free names refer to.
      const implementation = (): never => {
        throw new Error("style() only runs on the GPU; use Evaluate on the CPU")
      }
      const registry = ((globalThis as any).__TYPEGPU_META__ ??= new WeakMap<object, unknown>()) as WeakMap<object, unknown>
      registry.set(implementation, {
        v: 1,
        name: `style_${ident(layer.id)}`,
        ast: { params: [{ type: "i", name: "feature" }, { type: "i", name: "status" }], body, externalNames: ["d", "std", "Styled", "camera", "env"] },
        externals: { d, std, Styled, camera, env }
      })
      return tgpu.fn([bridge.Feature, d.u32], Styled)(implementation as any) as any
    }
  }
}
