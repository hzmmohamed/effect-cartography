/**
 * The shader's expression semantics in JavaScript, read off the same `Ir` the
 * GLSL printer reads. Tests run it against `Evaluate` (the reference
 * interpreter) over random features, zooms, states and statuses; picking runs
 * it to ask "how big is this circle, and is it visible, right now?".
 *
 * It mirrors the GLSL operators one for one (`mix` for interpolate, a chain of
 * ternaries for step, float equality on encoded values), but in doubles; the
 * GPU's float32 differs in the last bits only.
 */
import { NULL } from "./Encode.ts"
import type { Ir, RGBA } from "./Ir.ts"

const NULL32 = Math.fround(NULL)
const f32 = Math.fround

export interface Env {
  readonly zoom: number
  /** A feature's attribute value: a float, or RGBA for a colour attribute. */
  readonly attr: (slot: number) => number | RGBA
  readonly state: (slot: number) => number
  readonly theme: (slot: number) => RGBA
  /** The tag index stored in the feature's texel. */
  readonly status: (channel: number) => number
}

export type Value = number | boolean | RGBA

const mix = (a: Value, b: Value, t: number): Value => {
  if (typeof a === "number" && typeof b === "number") return a + (b - a) * t
  const x = a as RGBA
  const y = b as RGBA
  return [x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t, x[3] + (y[3] - x[3]) * t]
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x))

export const run = (ir: Ir, env: Env): Value => {
  const num = (x: Ir) => run(x, env) as number
  const bool = (x: Ir) => run(x, env) as boolean
  switch (ir._tag) {
    case "Const":
      return typeof ir.value === "number" ? f32(ir.value) : ir.value
    case "Zoom":
      return env.zoom
    case "Attr": {
      const v = env.attr(ir.slot)
      return ir.ty === "bool" ? (v as number) > 0.5 : typeof v === "number" ? f32(v) : v
    }
    case "State":
      return f32(env.state(ir.slot))
    case "Theme":
      return env.theme(ir.slot)
    case "Status": {
      const i = Math.min(Math.max(0, Math.round(env.status(ir.channel))), ir.codes.length - 1)
      return f32(ir.codes[i]!)
    }
    case "Table": {
      const i = env.attr(ir.slot) as number
      for (let k = 0; k < ir.entries.length - 1; k++) if (i === k) return run(ir.entries[k]!, env)
      return run(ir.entries[ir.entries.length - 1]!, env)
    }
    case "Op": {
      const [a, b] = ir.args
      switch (ir.op) {
        case "+":
          return num(a!) + num(b!)
        case "-":
          return num(a!) - num(b!)
        case "*":
          return num(a!) * num(b!)
        case "/":
          return num(a!) / num(b!)
        case "min":
          return Math.min(num(a!), num(b!))
        case "max":
          return Math.max(num(a!), num(b!))
        case "sqrt":
          return Math.sqrt(num(a!))
        case "==":
          return num(a!) === num(b!)
        case "!=":
          return num(a!) !== num(b!)
        case ">":
          return num(a!) > num(b!)
        case "<":
          return num(a!) < num(b!)
        case "!":
          return !bool(a!)
        case "all":
          return ir.args.every(bool)
        case "any":
          return ir.args.some(bool)
        case "coalesce": {
          for (const x of ir.args.slice(0, -1)) {
            const v = num(x)
            if (v !== NULL32) return v
          }
          return num(ir.args[ir.args.length - 1]!)
        }
        case "b2f":
          return bool(a!) ? 1 : 0
        case "f2b":
          return num(a!) !== 0
      }
      throw new Error(`no mirror for ${ir.op}`)
    }
    case "Curve": {
      const x = num(ir.input)
      if (ir.kind === "step") {
        let out = run(ir.base!, env)
        for (const [z, o] of ir.stops) out = x >= z ? run(o, env) : out
        return out
      }
      let out = run(ir.stops[0]![1], env)
      for (let i = 1; i < ir.stops.length; i++) {
        const [z0] = ir.stops[i - 1]!
        const [z1, o] = ir.stops[i]!
        out = mix(out, run(o, env), clamp01((x - z0) / (z1 - z0)))
      }
      return out
    }
    case "Match": {
      const x = num(ir.input)
      for (const [k, o] of ir.cases) if (x === k) return run(o, env)
      return run(ir.fallback, env)
    }
    case "Case": {
      for (const [c, o] of ir.branches) if (bool(c)) return run(o, env)
      return run(ir.fallback, env)
    }
  }
}
