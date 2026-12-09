/** One-line text for an expression subtree, for the binding plan in reports and on the demo's GPU tab. */
import type { Node } from "../internal/node.ts"

const infix = new Set(["+", "-", "*", "/", "==", "!=", ">", "<"])

export const show = (n: Node): string => {
  switch (n._tag) {
    case "Lit":
      return JSON.stringify(n.value)
    case "Zoom":
      return "zoom"
    case "Get":
      return n.field
    case "Derived":
      return n.name ?? n.field
    case "State":
      return `state(${n.key.name})`
    case "Status":
      return `status(${n.status.name})`
    case "Token":
      return `theme(${n.token})`
    case "ColorOp":
      return `${n.op}(${show(n.color)}, ${n.amount})`
    case "Call":
      if (infix.has(n.op) && n.args.length === 2) return `(${show(n.args[0]!)} ${n.op} ${show(n.args[1]!)})`
      if (n.op === "==" && n.args.length === 2) return `(${show(n.args[0]!)} == ${show(n.args[1]!)})`
      return `${n.op}(${n.args.map(show).join(", ")})`
    case "Curve":
      return `${n.kind}(${show(n.input)}${n.base ? `, ${show(n.base)}` : ""}, ${
        n.stops.map(([z, o]) => `${z}→${show(o)}`).join(", ")
      })`
    case "Match":
      return `match(${show(n.input)}, ${n.cases.map(([k, o]) => `${k}→${show(o)}`).join(", ")}, else ${show(n.fallback)})`
    case "Case":
      return `case(${n.branches.map(([c, o]) => `${show(c)} ? ${show(o)}`).join(", ")}, else ${show(n.fallback)})`
  }
}
