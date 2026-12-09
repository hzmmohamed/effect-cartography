/**
 * Spike: compile a circle layer of the staged style straight to a shader, with
 * each dependency tier bound at the rate it changes:
 *
 *   static            → a constant in the shader source
 *   zoom              → one uniform
 *   feature:<source>  → an instanced vertex attribute, uploaded once
 *   status:<source>   → one texel per feature in a small texture
 *   state             → one uniform per key
 *   theme token       → one uniform per token (MapLibre folds it into the style, so a theme switch re-tiles)
 *
 * Nothing is evaluated per feature in JavaScript after the upload: a state,
 * status or theme change writes one uniform or one texel.
 *
 * Strings are dictionary-encoded: every string the expression can meet gets a
 * small integer, the same table for literals, fields, state and status tags.
 */
import type { Layer as L, Theme } from "@stagemap/style"

type Layer = L.Layer
type Palette = Theme.Palette
import * as Color from "../../packages/style/src/internal/color.ts"
import type { Node } from "../../packages/style/src/internal/node.ts"

type Ty = "num" | "color" | "bool" | "enum"

export interface Attribute {
  readonly name: string
  readonly kind: "num" | "enum"
  /** Reads the value from a feature's properties (a field, or a host derivation). */
  readonly read: (properties: any) => unknown
}

export interface Compiled {
  readonly vertex: string
  readonly fragment: string
  readonly attributes: ReadonlyArray<Attribute>
  /** uniform name → state key name; `enum` ones take `code(value)` */
  readonly state: ReadonlyArray<{ readonly uniform: string; readonly key: string; readonly kind: "num" | "enum"; readonly initial: unknown }>
  readonly tokens: ReadonlyArray<keyof Palette>
  readonly status: ReadonlyArray<{ readonly name: string; readonly initial: string }>
  /** The dictionary: string → code. `null` is -1. */
  readonly code: (value: unknown) => number
  /** How many nodes ended up at each binding rate: the cost model, per tier. */
  readonly instanced: boolean
  readonly tiers: Readonly<Record<"constant" | "zoom" | "attribute" | "status" | "state" | "theme", number>>
}

const f = (x: number) => (Number.isInteger(x) ? x.toFixed(1) : String(x))
const ident = (s: string) => s.replace(/[^A-Za-z0-9]/g, "_")

export const compileCircle = (layer: Layer, options: { readonly statusTexture?: boolean; readonly instanced?: boolean } = {}): Compiled => {
  const dictionary = new Map<string, number>()
  const code = (value: unknown): number => {
    if (value === null || value === undefined) return -1
    if (typeof value === "number") return value
    const s = String(value)
    let c = dictionary.get(s)
    if (c === undefined) dictionary.set(s, c = dictionary.size)
    return c
  }
  const attributes = new Map<string, Attribute>()
  const state = new Map<string, Compiled["state"][number]>()
  const tokens = new Set<keyof Palette>()
  const status = new Map<string, { name: string; initial: string }>()
  const tiers = { constant: 0, zoom: 0, attribute: 0, status: 0, state: 0, theme: 0 }
  const lines: Array<string> = []
  let temps = 0
  const temp = (ty: Ty, expr: string) => {
    const name = `t${temps++}`
    lines.push(`  ${ty === "color" ? "vec4" : ty === "bool" ? "bool" : "float"} ${name} = ${expr};`)
    return name
  }

  const isStringy = (n: Node): boolean =>
    (n._tag === "Lit" && (typeof n.value === "string" || n.value === null)) || n._tag === "Status" ||
    (n._tag === "State" && typeof n.key.initial !== "number")

  const go = (n: Node, ty: Ty): string => {
    switch (n._tag) {
      case "Lit": {
        tiers.constant++
        if (ty === "color") {
          const [r, g, b, a] = Color.parse(String(n.value))
          return `vec4(${f(r / 255)}, ${f(g / 255)}, ${f(b / 255)}, ${f(a)})`
        }
        if (ty === "bool") return n.value ? "true" : "false"
        return f(ty === "enum" ? code(n.value) : Number(n.value))
      }
      case "Zoom":
        tiers.zoom++
        return "u_zoom"
      case "Get":
      case "Derived": {
        tiers.attribute++
        const kind = ty === "enum" ? "enum" : "num"
        const name = `a_${ident(n.field)}`
        const read = n._tag === "Derived" ? n.fn : (p: any) => p[n.field]
        attributes.set(name, { name, kind, read })
        return name
      }
      case "State": {
        tiers.state++
        const kind = ty === "enum" ? "enum" : "num"
        const uniform = `u_s_${ident(n.key.name)}`
        state.set(uniform, { uniform, key: n.key.name, kind, initial: n.key.initial })
        return uniform
      }
      case "Status": {
        tiers.status++
        status.set(n.status.name, { name: n.status.name, initial: n.status.initial })
        for (const tag of n.status.tags) code(tag)
        return "status"
      }
      case "Token":
        tiers.theme++
        tokens.add(n.token as keyof Palette)
        return `u_t_${ident(n.token)}`
      case "ColorOp": {
        const c = temp("color", go(n.color, "color"))
        if (n.op === "darken") return `vec4(${c}.rgb * ${f(1 - n.amount)}, ${c}.a)`
        if (n.op === "lighten") return `vec4(${c}.rgb + (1.0 - ${c}.rgb) * ${f(n.amount)}, ${c}.a)`
        return `vec4(${c}.rgb, ${f(n.amount)})`
      }
      case "Call": {
        const [a, b] = n.args
        const bin = (op: string, t: Ty) => `(${go(a!, t)} ${op} ${go(b!, t)})`
        switch (n.op) {
          case "+": case "-": case "*": case "/":
            return bin(n.op, "num")
          case "min": case "max":
            return `${n.op}(${go(a!, "num")}, ${go(b!, "num")})`
          case "sqrt":
            return `sqrt(${go(a!, "num")})`
          case ">": case "<":
            return bin(n.op, "num")
          case "==": case "!=":
            return bin(n.op, isStringy(a!) || isStringy(b!) ? "enum" : "num")
          case "!":
            return `(!${go(a!, "bool")})`
          case "all":
            return `(${n.args.map((x) => go(x, "bool")).join(" && ")})`
          case "any":
            return `(${n.args.map((x) => go(x, "bool")).join(" || ")})`
        }
        throw new Error(`no GLSL for "${n.op}"`)
      }
      case "Curve": {
        const x = temp("num", go(n.input, "num"))
        if (n.kind === "step") {
          let out = go(n.base!, ty)
          for (const [z, o] of n.stops) out = `(${x} >= ${f(z)} ? ${go(o, ty)} : ${out})`
          return out
        }
        let out = go(n.stops[0]![1], ty)
        for (let i = 1; i < n.stops.length; i++) {
          const [z0] = n.stops[i - 1]!
          const [z1, o] = n.stops[i]!
          out = `mix(${out}, ${go(o, ty)}, clamp((${x} - ${f(z0)}) / ${f(z1 - z0)}, 0.0, 1.0))`
        }
        return out
      }
      case "Match": {
        const inTy: Ty = n.cases.every(([k]) => typeof k === "string") ? "enum" : "num"
        const x = temp("num", go(n.input, inTy))
        let out = go(n.fallback, ty)
        for (const [k, o] of [...n.cases].reverse()) out = `(${x} == ${f(code(k))} ? ${go(o, ty)} : ${out})`
        return out
      }
      case "Case": {
        let out = go(n.fallback, ty)
        for (const [c, o] of [...n.branches].reverse()) out = `(${go(c, "bool")} ? ${go(o, ty)} : ${out})`
        return out
      }
    }
  }

  const prop = (name: string, ty: Ty, fallback: string) => {
    const n = layer.paint[name]
    return n === undefined ? fallback : go(n, ty)
  }
  const out = (decl: string, expr: string) => lines.push(`  ${decl} = ${expr};`)
  out("v_radius", prop("circle-radius", "num", "5.0"))
  out("v_color", prop("circle-color", "color", "vec4(0.0, 0.0, 0.0, 1.0)"))
  out("v_stroke", prop("circle-stroke-color", "color", "vec4(0.0, 0.0, 0.0, 1.0)"))
  out("v_strokeWidth", prop("circle-stroke-width", "num", "0.0"))
  out("float opacity", prop("circle-opacity", "num", "1.0"))
  out("float strokeOpacity", prop("circle-stroke-opacity", "num", "1.0"))
  out("bool visible", layer.visibleWhen === undefined ? "true" : go(layer.visibleWhen, "bool"))
  if (layer.filter !== undefined) out("visible", `visible && ${go(layer.filter, "bool")}`)

  const usesStatus = status.size > 0 && options.statusTexture !== false
  // one quad per instance, or four vertices per feature (what MapLibre uploads)
  const instanced = options.instanced !== false
  const feature = instanced ? "gl_InstanceID" : "(gl_VertexID / 4)"
  const vertex = `#version 300 es
precision highp float;
precision highp int;
uniform mat4 u_matrix;
uniform vec2 u_viewport;
uniform float u_zoom;
${usesStatus ? "uniform highp usampler2D u_status;\nuniform int u_statusWidth;" : ""}
${[...state.values()].map((s) => `uniform float ${s.uniform};`).join("\n")}
${[...tokens].map((t) => `uniform vec4 u_t_${ident(t)};`).join("\n")}
in vec2 a_pos;
${instanced ? "// per-vertex, bound to location 0: some drivers draw nothing when every attribute is instanced\nin float a_corner;" : ""}
${[...attributes.values()].map((a) => `in float ${a.name};`).join("\n")}
flat out vec4 v_color;
flat out vec4 v_stroke;
flat out float v_radius;
flat out float v_strokeWidth;
out vec2 v_extrude;
const vec2 corners[4] = vec2[4](vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0), vec2(1.0, 1.0));
void main() {
${usesStatus ? `  float status = float(texelFetch(u_status, ivec2(${feature} % u_statusWidth, ${feature} / u_statusWidth), 0).r);` : "  float status = 0.0;"}
${lines.join("\n")}
  // premultiplied, as MapLibre blends
  v_color = vec4(v_color.rgb * v_color.a, v_color.a) * opacity;
  v_stroke = vec4(v_stroke.rgb * v_stroke.a, v_stroke.a) * strokeOpacity;
  vec2 corner = corners[${instanced ? "int(a_corner)" : "gl_VertexID % 4"}];
  v_extrude = corner;
  vec4 centre = u_matrix * vec4(a_pos, 0.0, 1.0);
  float size = v_radius + v_strokeWidth + 1.0;
  gl_Position = visible ? vec4(centre.xy + corner * size * 2.0 / u_viewport * centre.w, centre.zw) : vec4(2.0, 2.0, 2.0, 1.0);
}
`
  // The same edge maths as MapLibre's circle fragment shader.
  const fragment = `#version 300 es
precision highp float;
uniform float u_pixelRatio;
flat in vec4 v_color;
flat in vec4 v_stroke;
flat in float v_radius;
flat in float v_strokeWidth;
in vec2 v_extrude;
out vec4 fragColor;
void main() {
  float total = v_radius + v_strokeWidth;
  float d = length(v_extrude) * (total + 1.0) / total;
  float blur = -1.0 / u_pixelRatio / total;
  float opacity = smoothstep(0.0, blur, d - 1.0);
  float stroke = v_strokeWidth < 0.01 ? 0.0 : smoothstep(blur, 0.0, d - v_radius / total);
  fragColor = opacity * mix(v_color, v_stroke, stroke);
}
`
  return { vertex, fragment, attributes: [...attributes.values()], state: [...state.values()], tokens: [...tokens], status: [...status.values()], code, instanced, tiers }
}
