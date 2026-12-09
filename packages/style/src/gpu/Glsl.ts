/**
 * `Ir` → GLSL ES 3.0, and the two programs that draw with it: circles (one
 * quad per feature) and lines (one quad per segment, a capsule in the
 * fragment shader, so joins are round).
 *
 * Every property is computed once per vertex and handed to the fragment
 * shader as a flat varying. A program comes in two variants that differ only
 * in how a quad's corner is found: instanced (one instance per feature, the
 * corner from a per-vertex attribute pinned to location 0) and plain (four
 * vertices per feature, the corner from `gl_VertexID`). Attribute 0 is never
 * instanced: ANGLE's OpenGL backend on Mesa (Intel Iris Xe) draws nothing
 * when it is.
 */
import { NULL } from "./Encode.ts"
import type { Ir, Ty } from "./Ir.ts"
import { type Lowered, properties } from "./Lower.ts"

export const STATUS_WIDTH = 1024

/** A float literal GLSL accepts. */
export const float = (x: number): string => {
  if (!Number.isFinite(x)) return x > 0 ? "1e30" : x < 0 ? "-1e30" : "0.0"
  const s = String(x)
  return /[.e]/.test(s) ? s : `${s}.0`
}

const glslType = (ty: Ty) => (ty === "color" ? "vec4" : ty === "bool" ? "bool" : "float")

/** Prints expressions, hoisting curve and match inputs into temporaries. */
const printer = () => {
  const lines: Array<string> = []
  let temps = 0
  const temp = (ty: Ty, expr: string) => {
    const name = `t${temps++}`
    lines.push(`  ${glslType(ty)} ${name} = ${expr};`)
    return name
  }
  const go = (ir: Ir): string => {
    switch (ir._tag) {
      case "Const": {
        if (ir.ty === "color") {
          const [r, g, b, a] = ir.value as ReadonlyArray<number>
          return `vec4(${float(r!)}, ${float(g!)}, ${float(b!)}, ${float(a!)})`
        }
        if (ir.ty === "bool") return ir.value ? "true" : "false"
        return float(ir.value as number)
      }
      case "Zoom":
        return "u_zoom"
      case "Attr":
        return ir.ty === "bool" ? `(a_f${ir.slot} > 0.5)` : `a_f${ir.slot}`
      case "State":
        return `u_state${ir.slot}`
      case "Theme":
        return `u_theme${ir.slot}`
      case "Status":
        return `STATUS${ir.channel}[min(int(status.${"rgba"[ir.channel]}), ${ir.codes.length - 1})]`
      case "Table": {
        const i = `a_f${ir.slot}`
        let out = go(ir.entries[ir.entries.length - 1]!)
        for (let k = ir.entries.length - 2; k >= 0; k--) out = `(${i} == ${float(k)} ? ${go(ir.entries[k]!)} : ${out})`
        return out
      }
      case "Op": {
        const a = ir.args.map(go)
        switch (ir.op) {
          case "min":
          case "max":
            return `${ir.op}(${a[0]}, ${a[1]})`
          case "sqrt":
            return `sqrt(${a[0]})`
          case "!":
            return `(!${a[0]})`
          case "all":
            return `(${a.join(" && ")})`
          case "any":
            return `(${a.join(" || ")})`
          case "coalesce": {
            let out = a[a.length - 1]!
            for (let k = a.length - 2; k >= 0; k--) {
              const t = temp("num", a[k]!)
              out = `(${t} != NULLV ? ${t} : ${out})`
            }
            return out
          }
          case "b2f":
            return `(${a[0]} ? 1.0 : 0.0)`
          case "f2b":
            return `(${a[0]} != 0.0)`
          default:
            return `(${a[0]} ${ir.op} ${a[1]})`
        }
      }
      case "Curve": {
        const x = temp("num", go(ir.input))
        if (ir.kind === "step") {
          let out = go(ir.base!)
          for (const [z, o] of ir.stops) out = `(${x} >= ${float(z)} ? ${go(o)} : ${out})`
          return out
        }
        let out = go(ir.stops[0]![1])
        for (let i = 1; i < ir.stops.length; i++) {
          const [z0] = ir.stops[i - 1]!
          const [z1, o] = ir.stops[i]!
          out = `mix(${out}, ${go(o)}, clamp((${x} - ${float(z0)}) / ${float(z1 - z0)}, 0.0, 1.0))`
        }
        return out
      }
      case "Match": {
        const x = temp("num", go(ir.input))
        let out = go(ir.fallback)
        for (const [k, o] of [...ir.cases].reverse()) out = `(${x} == ${float(k)} ? ${go(o)} : ${out})`
        return out
      }
      case "Case": {
        let out = go(ir.fallback)
        for (const [c, o] of [...ir.branches].reverse()) out = `(${go(c)} ? ${go(o)} : ${out})`
        return out
      }
    }
  }
  return {
    lines,
    /** Declare `name` as the value of `ir`. */
    assign: (decl: string, ir: Ir) => lines.push(`  ${decl} = ${go(ir)};`)
  }
}

export interface Shaders {
  readonly vertex: string
  readonly fragment: string
}

const declarations = (plan: Lowered) =>
  [
    ...plan.state.map((s) => `uniform float ${s.uniform}; // state ${s.key}`),
    ...plan.theme.map((t) => `uniform vec4 ${t.uniform}; // ${t.label}`),
    ...(plan.status.length ? ["uniform highp usampler2D u_status;"] : []),
    ...plan.attributes.map((a) => `in ${a.ty === "color" ? "vec4" : "float"} ${a.name}; // ${a.label}`),
    ...plan.status.map((s, c) => {
      const codes = (plan.dictionary.length ? s.tags.map((t) => plan.dictionary.find(([k]) => k === t)![1]) : [])
      return `const float STATUS${c}[${codes.length}] = float[${codes.length}](${codes.map(float).join(", ")}); // ${s.name}: ${s.tags.join(", ")}`
    })
  ].join("\n")

const statusFetch = (plan: Lowered) =>
  plan.status.length
    ? `  int feature = int(a_index + 0.5);\n  uvec4 status = texelFetch(u_status, ivec2(feature % ${STATUS_WIDTH}, feature / ${STATUS_WIDTH}), 0);`
    : ""

const header = (instanced: boolean) =>
  `#version 300 es
${instanced ? "#define INSTANCED" : "// not instanced: four vertices per quad"}
precision highp float;
precision highp int;
const float NULLV = ${float(NULL)};`

const corner = (instanced: boolean, kind: "circle" | "line") =>
  instanced
    ? `  vec2 corner = ${kind === "circle" ? "corners" : "ends"}[int(a_corner)];`
    : `  vec2 corner = ${kind === "circle" ? "corners" : "ends"}[gl_VertexID % 4];`

const circle = (plan: Lowered, instanced: boolean): Shaders => {
  const p = printer()
  const props = plan.props
  p.assign("float radius", props["circle-radius"]!)
  p.assign("vec4 color", props["circle-color"]!)
  p.assign("float opacity", props["circle-opacity"]!)
  p.assign("float blur", props["circle-blur"]!)
  p.assign("float strokeWidth", props["circle-stroke-width"]!)
  p.assign("vec4 strokeColor", props["circle-stroke-color"]!)
  p.assign("float strokeOpacity", props["circle-stroke-opacity"]!)
  p.assign("bool visible", plan.visible)
  const vertex = `${header(instanced)}
uniform mat4 u_matrix;
uniform vec2 u_viewport;
uniform float u_zoom;
${instanced ? "in float a_corner; // per vertex, location 0\n" : ""}in vec2 a_pos;
in float a_index;
${declarations(plan)}
flat out vec4 v_color;
flat out vec4 v_stroke;
flat out float v_radius;
flat out float v_strokeWidth;
flat out float v_blur;
out vec2 v_extrude;
const vec2 corners[4] = vec2[4](vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0), vec2(1.0, 1.0));
void main() {
${statusFetch(plan)}
${p.lines.join("\n")}
  // premultiplied, as MapLibre blends
  v_color = vec4(color.rgb * color.a, color.a) * opacity;
  v_stroke = vec4(strokeColor.rgb * strokeColor.a, strokeColor.a) * strokeOpacity;
  v_radius = radius;
  v_strokeWidth = strokeWidth;
  v_blur = blur;
${corner(instanced, "circle")}
  v_extrude = corner;
  vec4 centre = u_matrix * vec4(a_pos, 0.0, 1.0);
  float size = radius + strokeWidth + 1.0;
  gl_Position = visible && centre.w > 0.0
    ? vec4(centre.xy + corner * size * 2.0 / u_viewport * centre.w, centre.zw)
    : vec4(2.0, 2.0, 2.0, 1.0);
}
`
  // MapLibre's circle edge: antialiasblur = -max(1 / dpr / (radius + stroke), blur)
  const fragment = `#version 300 es
precision highp float;
uniform float u_pixelRatio;
flat in vec4 v_color;
flat in vec4 v_stroke;
flat in float v_radius;
flat in float v_strokeWidth;
flat in float v_blur;
in vec2 v_extrude;
out vec4 fragColor;
void main() {
  float total = v_radius + v_strokeWidth;
  float d = length(v_extrude) * (total + 1.0) / total;
  float aa = -max(1.0 / u_pixelRatio / total, v_blur);
  float edge = smoothstep(0.0, aa, d - 1.0);
  float stroke = v_strokeWidth < 0.01 ? 0.0 : smoothstep(aa, 0.0, d - v_radius / total);
  fragColor = edge * mix(v_color, v_stroke, stroke);
}
`
  return { vertex, fragment }
}

const CAP = { butt: 0, round: 1, square: 2 } as const

const line = (plan: Lowered, instanced: boolean): Shaders => {
  const p = printer()
  const props = plan.props
  p.assign("float width", props["line-width"]!)
  p.assign("vec4 color", props["line-color"]!)
  p.assign("float opacity", props["line-opacity"]!)
  p.assign("float blur", props["line-blur"]!)
  p.assign("bool visible", plan.visible)
  const vertex = `${header(instanced)}
uniform mat4 u_matrix;
uniform vec2 u_viewport;
uniform float u_zoom;
uniform float u_pixelRatio;
${instanced ? "in float a_corner; // per vertex, location 0\n" : ""}in vec2 a_p0;
in vec2 a_p1;
in float a_caps; // 1: the segment starts the line, 2: it ends it
in float a_index;
${declarations(plan)}
flat out vec4 v_color;
flat out float v_halfWidth;
flat out float v_blur;
flat out vec2 v_a;
flat out vec2 v_b;
flat out float v_caps;
out vec2 v_pos;
// x: which end of the segment, y: which side
const vec2 ends[4] = vec2[4](vec2(0.0, -1.0), vec2(1.0, -1.0), vec2(0.0, 1.0), vec2(1.0, 1.0));
void main() {
${statusFetch(plan)}
${p.lines.join("\n")}
  v_color = vec4(color.rgb * color.a, color.a) * opacity;
  v_halfWidth = width / 2.0;
  v_blur = blur;
  v_caps = a_caps;
${corner(instanced, "line")}
  vec4 c0 = u_matrix * vec4(a_p0, 0.0, 1.0);
  vec4 c1 = u_matrix * vec4(a_p1, 0.0, 1.0);
  // screen pixels (CSS), y up
  vec2 s0 = (c0.xy / c0.w * 0.5 + 0.5) * u_viewport;
  vec2 s1 = (c1.xy / c1.w * 0.5 + 0.5) * u_viewport;
  v_a = s0;
  v_b = s1;
  vec2 dir = s1 - s0;
  float len = length(dir);
  dir = len > 1e-6 ? dir / len : vec2(1.0, 0.0);
  vec2 normal = vec2(-dir.y, dir.x);
  float pad = width / 2.0 + blur + 1.0 + 1.0 / u_pixelRatio;
  vec2 at = corner.x < 0.5 ? s0 - dir * pad : s1 + dir * pad;
  vec2 px = at + normal * corner.y * pad;
  v_pos = px;
  bool drawn = visible && width > 0.0 && c0.w > 0.0 && c1.w > 0.0;
  gl_Position = drawn ? vec4(px / u_viewport * 2.0 - 1.0, 0.0, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
}
`
  // MapLibre's line edge: outset = half width + 0.5 / dpr, blurred over (blur + 1 / dpr)
  const fragment = `#version 300 es
precision highp float;
#define CAP ${CAP[plan.cap]} // 0 butt, 1 round, 2 square
uniform float u_pixelRatio;
flat in vec4 v_color;
flat in float v_halfWidth;
flat in float v_blur;
flat in vec2 v_a;
flat in vec2 v_b;
flat in float v_caps;
in vec2 v_pos;
out vec4 fragColor;
void main() {
  vec2 pa = v_pos - v_a;
  vec2 ba = v_b - v_a;
  float len2 = max(dot(ba, ba), 1e-6);
  float len = sqrt(len2);
  float t = dot(pa, ba) / len2;
  int caps = int(v_caps + 0.5);
  // pixels past an end of the whole line (interior joints are round)
  float beyond = 0.0;
  if (t < 0.0 && (caps & 1) != 0) beyond = -t * len;
  if (t > 1.0 && (caps & 2) != 0) beyond = (t - 1.0) * len;
  float d = length(pa - ba * clamp(t, 0.0, 1.0));
#if CAP != 1
  if (beyond > 0.0) d = abs(dot(pa, vec2(-ba.y, ba.x))) / len;
#endif
  float aa = 0.5 / u_pixelRatio;
  float blur = v_blur + 1.0 / u_pixelRatio;
  float alpha = clamp((v_halfWidth + aa - d) / blur, 0.0, 1.0);
#if CAP == 0
  alpha *= clamp((aa - beyond) / blur, 0.0, 1.0);
#elif CAP == 2
  alpha *= clamp((v_halfWidth + aa - beyond) / blur, 0.0, 1.0);
#endif
  if (alpha <= 0.0) discard;
  fragColor = v_color * alpha;
}
`
  return { vertex, fragment }
}

/**
 * A vertex shader that computes every property of `plan` exactly as the
 * drawing program does (same printer, same inputs) and writes them out for
 * transform feedback: `o0…` in `outputs` order, a bool as 1.0 / 0.0. The demo's
 * smoke test runs it on the GPU and compares each value with `Evaluate`.
 */
export const probe = (plan: Lowered): Shaders & { readonly outputs: ReadonlyArray<{ readonly name: string; readonly ty: Ty }> } => {
  const p = printer()
  const outputs = [
    ...Object.entries(plan.props).map(([name, ir]) => ({ name, ir, ty: properties[plan.kind][name]!.ty })),
    { name: "visible", ir: plan.visible, ty: "bool" as Ty }
  ]
  outputs.forEach((o, i) => p.assign(`${glslType(o.ty)} p${i}`, o.ir))
  const vertex = `${header(false)}
uniform float u_zoom;
in float a_index;
${declarations(plan)}
${outputs.map((o, i) => `out ${o.ty === "color" ? "vec4" : "float"} o${i};`).join("\n")}
void main() {
${statusFetch(plan)}
${p.lines.join("\n")}
${outputs.map((o, i) => `  o${i} = ${o.ty === "bool" ? `p${i} ? 1.0 : 0.0` : `p${i}`};`).join("\n")}
  gl_Position = vec4(0.0, 0.0, 0.0, 1.0);
}
`
  const fragment = "#version 300 es\nprecision highp float;\nout vec4 c;\nvoid main() { c = vec4(0.0); }\n"
  return { vertex, fragment, outputs: outputs.map((o) => ({ name: o.name, ty: o.ty })) }
}

export const shaders = (plan: Lowered, instanced: boolean): Shaders =>
  plan.kind === "circle" ? circle(plan, instanced) : line(plan, instanced)

/** The vertex attributes a program reads, with their sizes, besides `a_corner`. */
export const geometryAttributes = (kind: "circle" | "line"): ReadonlyArray<readonly [string, number]> =>
  kind === "circle" ? [["a_pos", 2], ["a_index", 1]] : [["a_p0", 2], ["a_p1", 2], ["a_caps", 1], ["a_index", 1]]
