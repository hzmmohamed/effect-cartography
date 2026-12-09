/**
 * A second interpreter for the same expression tree: plain JavaScript, no map.
 * Use it to unit-test styles ("every stop's radius is between 2 and 20"), to
 * hit-test (`Runtime.isVisible`), or to render a legend.
 */
import * as Color from "./internal/color.ts"
import type { Node } from "./internal/node.ts"
import type { Expr } from "./Expr.ts"
import type { Palette } from "./Theme.ts"

export interface Env {
  readonly zoom?: number
  readonly properties?: Readonly<Record<string, unknown>>
  readonly state?: Readonly<Record<string, unknown>>
  /** Status name → tag, for the feature being evaluated. */
  readonly status?: Readonly<Record<string, string>>
  readonly palette?: Palette
}

const num = (x: unknown) => x as number

/** The operators, shared with the gpu target's per-feature closures so both agree. */
export const ops: Readonly<Record<string, (...xs: Array<unknown>) => unknown>> = {
  "+": (a, b) => num(a) + num(b),
  "-": (a, b) => num(a) - num(b),
  "*": (a, b) => num(a) * num(b),
  "/": (a, b) => num(a) / num(b),
  min: (a, b) => Math.min(num(a), num(b)),
  max: (a, b) => Math.max(num(a), num(b)),
  sqrt: (a) => Math.sqrt(num(a)),
  "==": (a, b) => a === b,
  "!=": (a, b) => a !== b,
  ">": (a, b) => num(a) > num(b),
  "<": (a, b) => num(a) < num(b),
  "!": (a) => !a,
  all: (...xs) => xs.every(Boolean),
  any: (...xs) => xs.some(Boolean),
  coalesce: (...xs) => xs.find((x) => x !== null && x !== undefined) ?? null,
  concat: (...xs) => xs.map(String).join(""),
  upcase: (a) => String(a).toUpperCase(),
  "to-string": (a) => (a === null || a === undefined ? "" : String(a))
}

export const node = (n: Node, env: Env): unknown => {
  switch (n._tag) {
    case "Lit":
      return n.value
    case "Zoom":
      return env.zoom ?? 0
    case "Get":
      return env.properties?.[n.field] ?? null
    case "Derived":
      return n.fn(env.properties ?? {})
    case "State":
      return env.state && n.key.name in env.state ? env.state[n.key.name] : n.key.initial
    case "Status":
      return env.status?.[n.status.name] ?? n.status.initial
    case "Token": {
      if (!env.palette) throw new Error("evaluating a theme token needs `palette` in the env")
      return (env.palette as unknown as Record<string, unknown>)[n.token]
    }
    case "ColorOp":
      return Color.apply(n.op, String(node(n.color, env)), n.amount)
    case "Call": {
      const f = ops[n.op]
      if (!f) throw new Error(`no evaluator for "${n.op}"`)
      return f(...n.args.map((a) => node(a, env)))
    }
    case "Curve": {
      const x = num(node(n.input, env))
      const stops = n.stops
      if (n.kind === "step") {
        let out = n.base!
        for (const [z, o] of stops) if (x >= z) out = o
        return node(out, env)
      }
      const [z0, o0] = stops[0]!
      if (x <= z0) return node(o0, env)
      for (let i = 1; i < stops.length; i++) {
        const [z1, o1] = stops[i]!
        if (x <= z1) {
          const [za, oa] = stops[i - 1]!
          const a = node(oa, env)
          const b = node(o1, env)
          if (typeof a !== "number" || typeof b !== "number") return a // colours: nearest lower stop
          return a + ((b - a) * (x - za)) / (z1 - za)
        }
      }
      return node(stops[stops.length - 1]![1], env)
    }
    case "Match": {
      const x = node(n.input, env)
      for (const [k, o] of n.cases) if (k === x) return node(o, env)
      return node(n.fallback, env)
    }
    case "Case": {
      for (const [c, o] of n.branches) if (node(c, env)) return node(o, env)
      return node(n.fallback, env)
    }
  }
}

export const evaluate = <A>(expr: Expr<A, any>, env: Env = {}): A => node(expr.node, env) as A
