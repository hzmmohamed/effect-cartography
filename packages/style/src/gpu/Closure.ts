/**
 * Feature-tier subtrees, compiled once into a JavaScript closure per
 * attribute. The gpu target runs these once per feature at upload; the
 * result is the same as `Evaluate.node` (they share its operator table) but
 * skips the tree walk and the `switch` per node: see `bench-node.ts`
 * ("gpu attributes") for the measured difference.
 */
import { ops } from "../Evaluate.ts"
import type { Node } from "../internal/node.ts"

export type Properties = Readonly<Record<string, unknown>>
export type Fn = (properties: Properties) => unknown

export const compile = (n: Node): Fn => {
  switch (n._tag) {
    case "Lit": {
      const v = n.value
      return () => v
    }
    case "Get": {
      const field = n.field
      return (p) => p[field] ?? null
    }
    case "Derived":
      return n.fn as Fn
    case "Call": {
      const f = ops[n.op]
      if (!f) throw new Error(`no evaluator for "${n.op}"`)
      const args = n.args.map(compile)
      if (args.length === 1) {
        const [a] = args as [Fn]
        return (p) => f(a(p))
      }
      if (args.length === 2) {
        const [a, b] = args as [Fn, Fn]
        return (p) => f(a(p), b(p))
      }
      return (p) => f(...args.map((a) => a(p)))
    }
    case "Curve": {
      const input = compile(n.input)
      const stops = n.stops.map(([z, o]) => [z, compile(o)] as const)
      if (n.kind === "step") {
        const base = compile(n.base!)
        return (p) => {
          const x = input(p) as number
          let out = base
          for (const [z, o] of stops) if (x >= z) out = o
          return out(p)
        }
      }
      return (p) => {
        const x = input(p) as number
        const [z0, o0] = stops[0]!
        if (x <= z0) return o0(p)
        for (let i = 1; i < stops.length; i++) {
          const [z1, o1] = stops[i]!
          if (x <= z1) {
            const [za, oa] = stops[i - 1]!
            const a = oa(p)
            const b = o1(p)
            if (typeof a !== "number" || typeof b !== "number") return a
            return a + ((b - a) * (x - za)) / (z1 - za)
          }
        }
        return stops[stops.length - 1]![1](p)
      }
    }
    case "Match": {
      const input = compile(n.input)
      const table = new Map<unknown, Fn>()
      for (const [k, o] of n.cases) if (!table.has(k)) table.set(k, compile(o))
      const fallback = compile(n.fallback)
      return (p) => (table.get(input(p)) ?? fallback)(p)
    }
    case "Case": {
      const branches = n.branches.map(([c, o]) => [compile(c), compile(o)] as const)
      const fallback = compile(n.fallback)
      return (p) => {
        for (const [c, o] of branches) if (c(p)) return o(p)
        return fallback(p)
      }
    }
    default:
      throw new Error(`${n._tag} is not a feature-tier node`)
  }
}
