/**
 * The shader-side expression tree of the gpu target. `Lower` builds it from
 * an `Expr` node once every subtree has been bound at its rate; `Glsl` prints
 * it and `Mirror` runs it in JavaScript (for tests and for picking), so both
 * read exactly the same tree.
 *
 * Every leaf names a binding rate:
 *
 * | leaf     | bound as                                   | a change costs        |
 * |----------|--------------------------------------------|-----------------------|
 * | `Const`  | a literal in the shader text               | a program rebuild     |
 * | `Zoom`   | the `u_zoom` uniform                       | nothing (per frame)   |
 * | `Attr`   | a vertex attribute, one value per feature  | an upload             |
 * | `State`  | one float uniform per state key            | one uniform           |
 * | `Theme`  | one vec4 uniform per static themed colour  | one uniform           |
 * | `Status` | one texel channel per feature              | one texel             |
 * | `Table`  | an attribute that picks one of a few colours (constants or theme uniforms) | as its parts |
 *
 * Scalars are floats. Strings, `null` and booleans are encoded into floats by
 * `Encode`, so equality, `match` and `coalesce` work on numbers.
 */

/** What a node produces in the shader: a float, a bool or a straight-alpha RGBA colour in 0..1. */
export type Ty = "num" | "bool" | "color"

export type RGBA = readonly [number, number, number, number]

export type Op =
  | "+"
  | "-"
  | "*"
  | "/"
  | "min"
  | "max"
  | "sqrt"
  | "=="
  | "!="
  | ">"
  | "<"
  | "!"
  | "all"
  | "any"
  | "coalesce"
  /** bool → 1.0 / 0.0, where a comparison reads a boolean */
  | "b2f"
  /** float → bool (`x != 0`), where a condition reads a boolean state value or field */
  | "f2b"

export type Ir =
  | { readonly _tag: "Const"; readonly ty: Ty; readonly value: number | boolean | RGBA }
  | { readonly _tag: "Zoom" }
  | { readonly _tag: "Attr"; readonly slot: number; readonly ty: Ty }
  | { readonly _tag: "State"; readonly slot: number }
  | { readonly _tag: "Theme"; readonly slot: number }
  /** `codes[tag index]` is the dictionary code of the tag stored in the texel. */
  | { readonly _tag: "Status"; readonly channel: number; readonly codes: ReadonlyArray<number> }
  | { readonly _tag: "Table"; readonly slot: number; readonly entries: ReadonlyArray<Ir> }
  | { readonly _tag: "Op"; readonly op: Op; readonly args: ReadonlyArray<Ir> }
  | {
    readonly _tag: "Curve"
    readonly kind: "interpolate" | "step"
    readonly ty: Ty
    readonly input: Ir
    readonly base: Ir | undefined
    readonly stops: ReadonlyArray<readonly [number, Ir]>
  }
  | {
    readonly _tag: "Match"
    readonly ty: Ty
    readonly input: Ir
    /** Keys already encoded. */
    readonly cases: ReadonlyArray<readonly [number, Ir]>
    readonly fallback: Ir
  }
  | { readonly _tag: "Case"; readonly ty: Ty; readonly branches: ReadonlyArray<readonly [Ir, Ir]>; readonly fallback: Ir }

const boolOps: ReadonlySet<Op> = new Set(["==", "!=", ">", "<", "!", "all", "any", "f2b"])

export const tyOf = (ir: Ir): Ty => {
  switch (ir._tag) {
    case "Const":
    case "Attr":
    case "Curve":
    case "Match":
    case "Case":
      return ir.ty
    case "Theme":
    case "Table":
      return "color"
    case "Op":
      return boolOps.has(ir.op) ? "bool" : "num"
    default:
      return "num"
  }
}
