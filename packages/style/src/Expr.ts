/**
 * Typed, staged expressions.
 *
 * `Expr<A, D>` is a value of type `A` that may depend on `D`:
 *
 * | D               | reads                          | MapLibre form          | cost of a change          |
 * |-----------------|--------------------------------|------------------------|---------------------------|
 * | never           | nothing (static)               | literal, folded        | recompile                 |
 * | "zoom"          | camera zoom                    | ["zoom"]               | free (per frame)          |
 * | "feature:<src>" | a property of a feature of src | ["get", …]             | tiles rebuilt on data set |
 * | "status:<src>"  | per-feature UI status          | ["feature-state", …]   | repaint                   |
 * | "state"         | app state bound at runtime     | ["global-state", …]    | repaint (paint) / re-tile |
 *
 * Layer properties restrict `D`, so "this expression would force a re-tile" or
 * "this reads a field of another source" are compile errors, not runtime ones.
 */
import { pipeArguments, type Pipeable } from "effect/Pipeable"
import { lit as litNode, type Node } from "./internal/node.ts"
import type { StateKey } from "./State.ts"
import type { Status } from "./Status.ts"
import type { Source } from "./Source.ts"
import type { Palette } from "./Theme.ts"

export type { Node } from "./internal/node.ts"

export type Dep = "zoom" | "state" | `feature:${string}` | `status:${string}`

/** What a paint property of a layer on source `S` may read: everything. */
export type PaintDep<S extends string> = "zoom" | "state" | `feature:${S}` | `status:${S}`
/** What a layout property or filter may read: no runtime state (it would re-tile). */
export type LayoutDep<S extends string> = "zoom" | `feature:${S}`

/** CSS colours the renderer understands. `"banana"` is a type error. */
export type Color = `#${string}` | `rgb(${string})` | `rgba(${string})` | `hsl(${string})` | `hsla(${string})`

export interface Expr<out A, out D extends Dep = never> extends Pipeable {
  readonly node: Node
  /** phantom */ readonly _A?: A
  /** phantom */ readonly _D?: D
}

/** A property value: a plain constant or an expression. */
export type Value<A, D extends Dep = never> = A | Expr<A, D>

export type DepsOf<V> = V extends Expr<any, infer D> ? D : never
export type TypeOf<V> = V extends Expr<infer A, any> ? A : Widen<V>
type Widen<T> = T extends number ? number : T extends boolean ? boolean : T

const ExprProto: Pipeable = {
  pipe() {
    return pipeArguments(this, arguments)
  }
} as Pipeable

export const make = <A, D extends Dep = never>(node: Node): Expr<A, D> =>
  Object.assign(Object.create(ExprProto), { node })

export const isExpr = (u: unknown): u is Expr<unknown, Dep> =>
  typeof u === "object" && u !== null && Object.getPrototypeOf(u) === ExprProto

export const toNode = (v: Value<unknown, Dep>): Node => (isExpr(v) ? v.node : litNode(v))

const call = <A, D extends Dep>(op: string, ...args: ReadonlyArray<Value<unknown, Dep>>): Expr<A, D> =>
  make({ _tag: "Call", op, args: args.map(toNode) })

// ── leaves ───────────────────────────────────────────────────────────────────

export const lit = <A>(value: A): Expr<A> => make(litNode(value))

export const zoom: Expr<number, "zoom"> = make({ _tag: "Zoom" })

/** A design token, resolved from the `Theme` service at compile time. */
export const theme = <K extends keyof Palette>(token: K): Expr<Palette[K]> => make({ _tag: "Token", token })

/** App state bound at runtime (`Runtime.setState`). Compiles to `global-state`. */
export const state = <A>(key: StateKey<string, A>): Expr<A, "state"> => make({ _tag: "State", key })

/** The per-feature UI status (hovered, selected, …). Compiles to `feature-state`. */
export const status = <S extends string, Tag extends string>(
  source: Source<S, any>,
  status: Status<Tag>
): Expr<Tag, `status:${S}`> => make({ _tag: "Status", source: source.id, status })

// ── arithmetic ───────────────────────────────────────────────────────────────

type Num<D extends Dep> = Value<number, D>

export const add = <D1 extends Dep = never, D2 extends Dep = never>(a: Num<D1>, b: Num<D2>): Expr<number, D1 | D2> =>
  call("+", a, b)
export const sub = <D1 extends Dep = never, D2 extends Dep = never>(a: Num<D1>, b: Num<D2>): Expr<number, D1 | D2> =>
  call("-", a, b)
export const mul = <D1 extends Dep = never, D2 extends Dep = never>(a: Num<D1>, b: Num<D2>): Expr<number, D1 | D2> =>
  call("*", a, b)
export const div = <D1 extends Dep = never, D2 extends Dep = never>(a: Num<D1>, b: Num<D2>): Expr<number, D1 | D2> =>
  call("/", a, b)
export const min = <D1 extends Dep = never, D2 extends Dep = never>(a: Num<D1>, b: Num<D2>): Expr<number, D1 | D2> =>
  call("min", a, b)
export const max = <D1 extends Dep = never, D2 extends Dep = never>(a: Num<D1>, b: Num<D2>): Expr<number, D1 | D2> =>
  call("max", a, b)
export const sqrt = <D extends Dep = never>(a: Num<D>): Expr<number, D> => call("sqrt", a)
export const clamp = <D extends Dep = never>(a: Num<D>, lo: number, hi: number): Expr<number, D> =>
  min(max(a, lo), hi)

/** Data-last scaling, for `.pipe(Expr.scale(1.5))`. */
export const scale = (k: number) => <D extends Dep>(a: Expr<number, D>): Expr<number, D> => mul(a, k)

// ── curves ───────────────────────────────────────────────────────────────────

/**
 * Linear interpolation. Unlike raw style JSON, a zoom curve can sit anywhere:
 * `mul(interpolate(zoom, …), stop.riders)` is legal; the compiler hoists the
 * curve to the top level as MapLibre requires.
 */
export const interpolate = <A extends number | Color, DI extends Dep = never, DO extends Dep = never>(
  input: Expr<number, DI>,
  stops: ReadonlyArray<readonly [number, Value<A, DO>]>
): Expr<A, DI | DO> =>
  make({
    _tag: "Curve",
    kind: "interpolate",
    input: input.node,
    base: undefined,
    stops: stops.map(([z, o]) => [z, toNode(o)] as const)
  })

export const step = <A, DI extends Dep = never, DB extends Dep = never, DO extends Dep = never>(
  input: Expr<number, DI>,
  base: Value<A, DB>,
  stops: ReadonlyArray<readonly [number, Value<A, DO>]>
): Expr<A, DI | DB | DO> =>
  make({
    _tag: "Curve",
    kind: "step",
    input: input.node,
    base: toNode(base),
    stops: stops.map(([z, o]) => [z, toNode(o)] as const)
  })

// ── logic ────────────────────────────────────────────────────────────────────

export const eq = <A, D1 extends Dep = never, D2 extends Dep = never>(
  a: Value<A, D1>,
  b: Value<A, D2>
): Expr<boolean, D1 | D2> => call("==", a, b)
export const neq = <A, D1 extends Dep = never, D2 extends Dep = never>(
  a: Value<A, D1>,
  b: Value<A, D2>
): Expr<boolean, D1 | D2> => call("!=", a, b)
export const gt = <D1 extends Dep = never, D2 extends Dep = never>(a: Num<D1>, b: Num<D2>): Expr<boolean, D1 | D2> =>
  call(">", a, b)
export const lt = <D1 extends Dep = never, D2 extends Dep = never>(a: Num<D1>, b: Num<D2>): Expr<boolean, D1 | D2> =>
  call("<", a, b)
export const isNull = <D extends Dep = never>(a: Value<unknown, D>): Expr<boolean, D> => call("==", a, null)
export const not = <D extends Dep = never>(a: Value<boolean, D>): Expr<boolean, D> => call("!", a)

export const all = <const Cs extends ReadonlyArray<Value<boolean, Dep>>>(...cs: Cs): Expr<boolean, DepsOf<Cs[number]>> =>
  call("all", ...cs)
export const any = <const Cs extends ReadonlyArray<Value<boolean, Dep>>>(...cs: Cs): Expr<boolean, DepsOf<Cs[number]>> =>
  call("any", ...cs)

/** `cond ? then : otherwise`. */
export const when = <A, DC extends Dep = never, DT extends Dep = never, DE extends Dep = never>(
  cond: Value<boolean, DC>,
  then: Value<A, DT>,
  otherwise: Value<A, DE>
): Expr<A, DC | DT | DE> =>
  make({ _tag: "Case", branches: [[toNode(cond), toNode(then)]], fallback: toNode(otherwise) })

/**
 * Exhaustive match over a closed set of tags: a `Status`, or a Schema literal
 * union like `mode: "bus" | "metro"`. Adding a tag breaks every match that
 * doesn't handle it.
 */
export const match = <T extends string, DI extends Dep, A, DC extends Dep = never>(
  input: Expr<T, DI>,
  cases: { readonly [K in T]: Value<A, DC> }
): Expr<A, DI | DC> => {
  const entries = Object.entries(cases as Record<string, Value<unknown, Dep>>)
  const last = entries[entries.length - 1]!
  return make({
    _tag: "Match",
    input: input.node,
    cases: entries.slice(0, -1).map(([k, v]) => [k, toNode(v)] as const),
    fallback: toNode(last[1])
  })
}

/** Open match with a fallback, for fields that aren't a closed union. */
export const matchOr = <A, DI extends Dep, DC extends Dep = never, DF extends Dep = never>(
  input: Expr<string | number, DI>,
  cases: Readonly<Record<string, Value<A, DC>>>,
  fallback: Value<A, DF>
): Expr<A, DI | DC | DF> =>
  make({
    _tag: "Match",
    input: input.node,
    cases: Object.entries(cases).map(([k, v]) => [k, toNode(v)] as const),
    fallback: toNode(fallback)
  })

export const coalesce = <A, D1 extends Dep = never, D2 extends Dep = never>(
  a: Value<A | null, D1>,
  b: Value<A, D2>
): Expr<A, D1 | D2> => call("coalesce", a, b)

// ── strings ──────────────────────────────────────────────────────────────────

export const concat = <const Ps extends ReadonlyArray<Value<string | number, Dep>>>(
  ...parts: Ps
): Expr<string, DepsOf<Ps[number]>> => call("concat", ...parts)
export const upcase = <D extends Dep = never>(a: Value<string, D>): Expr<string, D> => call("upcase", a)
export const toString = <D extends Dep = never>(a: Value<unknown, D>): Expr<string, D> => call("to-string", a)

// ── static colour maths (folded at compile time) ─────────────────────────────

/**
 * Colour maths runs in the compiler, so it only accepts static colours (`D` =
 * `never`): darkening a feature-dependent colour is a type error rather than
 * an expression MapLibre can't evaluate.
 */
export const darken = (color: Value<Color>, amount: number): Expr<Color> =>
  make({ _tag: "ColorOp", op: "darken", color: toNode(color), amount })
export const lighten = (color: Value<Color>, amount: number): Expr<Color> =>
  make({ _tag: "ColorOp", op: "lighten", color: toNode(color), amount })
export const alpha = (color: Value<Color>, amount: number): Expr<Color> =>
  make({ _tag: "ColorOp", op: "alpha", color: toNode(color), amount })
