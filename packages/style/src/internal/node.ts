/**
 * The expression tree. Every `Expr` is a thin typed wrapper around one of these
 * nodes; interpreters (the MapLibre compiler, the JS evaluator, the analyser)
 * pattern-match on `_tag`. Nodes are plain data except `Derived`, which carries
 * the host function that computes a field (and, for a named derivation, the
 * registry key another process can resolve it by).
 */
import type { StateKey } from "../State.ts"
import type { Status } from "../Status.ts"

export type Node =
  | { readonly _tag: "Lit"; readonly value: unknown }
  | { readonly _tag: "Zoom" }
  | { readonly _tag: "Get"; readonly source: string; readonly field: string }
  | {
    readonly _tag: "Derived"
    readonly source: string
    readonly field: string
    readonly fn: (properties: any) => unknown
    /** Set by `Derivation.named`: the registry key, so the fn can cross a process boundary by name. */
    readonly name?: string | undefined
  }
  | { readonly _tag: "State"; readonly key: StateKey<string, any> }
  | { readonly _tag: "Status"; readonly source: string; readonly status: Status<string> }
  | { readonly _tag: "Token"; readonly token: string }
  | { readonly _tag: "Call"; readonly op: string; readonly args: ReadonlyArray<Node> }
  | {
    readonly _tag: "ColorOp"
    readonly op: "darken" | "lighten" | "alpha"
    readonly color: Node
    readonly amount: number
  }
  | {
    readonly _tag: "Curve"
    readonly kind: "interpolate" | "step"
    readonly input: Node
    /** `step` only: the output below the first stop. */
    readonly base: Node | undefined
    readonly stops: ReadonlyArray<readonly [number, Node]>
  }
  | {
    readonly _tag: "Match"
    readonly input: Node
    readonly cases: ReadonlyArray<readonly [string | number, Node]>
    readonly fallback: Node
  }
  | {
    readonly _tag: "Case"
    readonly branches: ReadonlyArray<readonly [Node, Node]>
    readonly fallback: Node
  }

export const lit = (value: unknown): Node => ({ _tag: "Lit", value })

export const children = (n: Node): ReadonlyArray<Node> => {
  switch (n._tag) {
    case "Call":
      return n.args
    case "ColorOp":
      return [n.color]
    case "Curve":
      return [n.input, ...(n.base ? [n.base] : []), ...n.stops.map(([, o]) => o)]
    case "Match":
      return [n.input, ...n.cases.map(([, o]) => o), n.fallback]
    case "Case":
      return [...n.branches.flatMap(([c, o]) => [c, o]), n.fallback]
    default:
      return []
  }
}

export const mapChildren = (n: Node, f: (child: Node) => Node): Node => {
  switch (n._tag) {
    case "Call":
      return { ...n, args: n.args.map(f) }
    case "ColorOp":
      return { ...n, color: f(n.color) }
    case "Curve":
      return {
        ...n,
        input: f(n.input),
        base: n.base && f(n.base),
        stops: n.stops.map(([z, o]) => [z, f(o)] as const)
      }
    case "Match":
      return { ...n, input: f(n.input), cases: n.cases.map(([k, o]) => [k, f(o)] as const), fallback: f(n.fallback) }
    case "Case":
      return {
        ...n,
        branches: n.branches.map(([c, o]) => [f(c), f(o)] as const),
        fallback: f(n.fallback)
      }
    default:
      return n
  }
}

/** Fold over every node in the tree (pre-order). */
export const walk = (n: Node, visit: (n: Node) => void): void => {
  visit(n)
  for (const c of children(n)) walk(c, visit)
}

/** What a node reads: the same strings as the `Dep` phantom type on `Expr`. */
export const deps = (n: Node): ReadonlySet<string> => {
  const out = new Set<string>()
  walk(n, (m) => {
    switch (m._tag) {
      case "Zoom":
        out.add("zoom")
        break
      case "Get":
      case "Derived":
        out.add(`feature:${m.source}`)
        break
      case "State":
        out.add("state")
        break
      case "Status":
        out.add(`status:${m.source}`)
        break
    }
  })
  return out
}
