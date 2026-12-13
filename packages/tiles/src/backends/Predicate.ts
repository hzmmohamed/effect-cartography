/**
 * Row predicates a columnar file can use to skip data: the part of a style's
 * `filter` / `visibleWhen` that reads only stored fields, lowered from the
 * expression tree.
 *
 * `lower(node, { state })` walks a boolean expression and keeps what it can
 * prove about rows from stored columns. Everything else becomes `true` (keep
 * the row), so the result is always *weaker* than the expression: it never
 * drops a row the style would draw. What lowers:
 *
 * | expression                               | predicate                          |
 * |------------------------------------------|------------------------------------|
 * | `eq/neq(field, literal)` (either side)   | `==` / `!=`                        |
 * | `gt/lt(field, literal)` (either side)    | `>` / `<`                          |
 * | `isNull(field)`                          | `== null`                          |
 * | `all(…)`, `any(…)`, `not(…)`             | `and`, `or`, negation (pushed in)  |
 * | `match(field, { k: true/false, … })`     | `in` / `not in`                    |
 * | `state(k)` with a value given            | the value, folded (`== null` too)  |
 * | anything reading zoom or status          | `true` (can't prune)               |
 * | a derived field (`load`)                 | `true`, unless it is stored as a column (`stored`) |
 *
 * Three uses: `canSkip` checks Parquet row-group statistics (min/max); `toQuery`
 * gives hyparquet's filter object for Page Index pruning; `test` is the exact
 * per-row check after the read.
 */
import { type Expr, Source } from "@stagemap/style"

type Node = Expr.Node

export type Scalar = string | number | boolean | null

export type Predicate =
  | { readonly op: "true" }
  | { readonly op: "false" }
  | { readonly op: "and" | "or"; readonly args: ReadonlyArray<Predicate> }
  | { readonly op: "==" | "!=" | ">" | "<" | ">=" | "<="; readonly field: string; readonly value: Scalar }
  | { readonly op: "in" | "nin"; readonly field: string; readonly values: ReadonlyArray<Scalar> }

export const TRUE: Predicate = { op: "true" }
const FALSE: Predicate = { op: "false" }

export interface LowerOptions {
  /** App state values to fold in (`selectedRoute: "R3"`); keys missing here use the key's initial value. */
  readonly state?: Readonly<Record<string, unknown>>
  /**
   * Derived fields stored as columns (baked by the producer), by derived field
   * name → column. `gt(load, 1)` pushes down only when `load` is stored.
   */
  readonly stored?: Readonly<Record<string, string>>
}

/** What `lower` did with each part: for the report. */
export interface Lowering {
  readonly predicate: Predicate
  /** Sub-expressions that became `true` (kept every row), with why. */
  readonly dropped: ReadonlyArray<string>
}

const and = (args: ReadonlyArray<Predicate>): Predicate => {
  const flat = args.flatMap((a) => (a.op === "and" ? a.args : [a])).filter((a) => a.op !== "true")
  if (flat.some((a) => a.op === "false")) return FALSE
  return flat.length === 0 ? TRUE : flat.length === 1 ? flat[0]! : { op: "and", args: flat }
}
const or = (args: ReadonlyArray<Predicate>): Predicate => {
  const flat = args.flatMap((a) => (a.op === "or" ? a.args : [a])).filter((a) => a.op !== "false")
  if (flat.some((a) => a.op === "true")) return TRUE
  return flat.length === 0 ? FALSE : flat.length === 1 ? flat[0]! : { op: "or", args: flat }
}

const flip = { "==": "!=", "!=": "==", ">": "<=", "<": ">=", ">=": "<", "<=": ">" } as const
const mirror = { "==": "==", "!=": "!=", ">": "<", "<": ">" } as const

const negate = (p: Predicate): Predicate => {
  switch (p.op) {
    case "true":
      return FALSE
    case "false":
      return TRUE
    case "and":
      return or(p.args.map(negate))
    case "or":
      return and(p.args.map(negate))
    case "in":
      return { op: "nin", field: p.field, values: p.values }
    case "nin":
      return { op: "in", field: p.field, values: p.values }
    default:
      return { op: flip[p.op], field: p.field, value: p.value }
  }
}

const show = (n: Node): string => {
  switch (n._tag) {
    case "Get":
    case "Derived":
      return n.field
    case "Lit":
      return JSON.stringify(n.value)
    case "State":
      return `state.${n.key.name}`
    case "Status":
      return `status.${n.status.name}`
    case "Zoom":
      return "zoom"
    case "Call":
      return `${n.op}(${n.args.map(show).join(", ")})`
    default:
      return n._tag.toLowerCase()
  }
}

/** Lower a boolean expression to a predicate that never excludes a row the expression keeps. */
export const lower = (node: Node, options: LowerOptions = {}): Lowering => {
  const dropped: Array<string> = []
  const keep = (n: Node, why: string): Predicate => (dropped.push(`${show(n)}: ${why}`), TRUE)

  /** A stored column, a literal or a folded state value; undefined when it is neither. */
  const operand = (n: Node): { readonly field: string } | { readonly value: Scalar } | undefined => {
    if (n._tag === "Get") return { field: n.field }
    if (n._tag === "Derived") {
      const column = options.stored?.[n.field]
      return column ? { field: column } : undefined
    }
    if (n._tag === "Lit" && (n.value === null || ["string", "number", "boolean"].includes(typeof n.value))) return { value: n.value as Scalar }
    if (n._tag === "State" && options.state) {
      const v = n.key.name in options.state ? options.state[n.key.name] : n.key.initial
      if (v === null || ["string", "number", "boolean"].includes(typeof v)) return { value: v as Scalar }
    }
    return undefined
  }

  const go = (n: Node): Predicate => {
    if (n._tag === "Lit") return n.value ? TRUE : FALSE
    if (n._tag === "State" && options.state) {
      const o = operand(n)
      return o && "value" in o ? (o.value ? TRUE : FALSE) : keep(n, "state value is not a scalar")
    }
    if (n._tag === "Match") {
      const input = operand(n.input)
      const bools = [...n.cases.map(([, o]) => o), n.fallback]
      if (!input || !("field" in input)) return keep(n, "match input is not a stored field")
      if (!bools.every((o) => o._tag === "Lit" && typeof o.value === "boolean")) return keep(n, "match outputs are not literal booleans")
      const fallback = (n.fallback as { value: boolean }).value
      const flipped = n.cases.filter(([, o]) => (o as { value: boolean }).value !== fallback).map(([k]) => k)
      return fallback ? { op: "nin", field: input.field, values: flipped } : { op: "in", field: input.field, values: flipped }
    }
    if (n._tag !== "Call") {
      if (n._tag === "Derived") return keep(n, "derived field not stored in the file")
      return keep(n, `reads ${n._tag.toLowerCase()}`)
    }
    switch (n.op) {
      case "all":
        return and(n.args.map(go))
      case "any":
        return or(n.args.map(go))
      case "!":
        return negate(go(n.args[0]!))
      case "==":
      case "!=":
      case ">":
      case "<": {
        const [a, b] = n.args.map(operand)
        if (a && b && "value" in a && "value" in b) {
          const ok = n.op === "==" ? a.value === b.value : n.op === "!=" ? a.value !== b.value
            : n.op === ">" ? Number(a.value) > Number(b.value) : Number(a.value) < Number(b.value)
          return ok ? TRUE : FALSE
        }
        if (a && "field" in a && b && "value" in b) return { op: n.op, field: a.field, value: b.value }
        if (b && "field" in b && a && "value" in a) return { op: mirror[n.op], field: b.field, value: a.value }
        return keep(n, "not a comparison of a stored field with a literal or state")
      }
      default:
        return keep(n, `operator ${n.op} is not lowered`)
    }
  }
  return { predicate: go(node), dropped }
}

/** Fields a predicate reads. */
export const fields = (p: Predicate): ReadonlyArray<string> => {
  const out = new Set<string>()
  const go = (q: Predicate): void => {
    if (q.op === "and" || q.op === "or") q.args.forEach(go)
    else if ("field" in q) out.add(q.field)
  }
  go(p)
  return [...out]
}

export const isTrivial = (p: Predicate) => p.op === "true"

// ── evaluation ───────────────────────────────────────────────────────────────

const cmp = (op: "==" | "!=" | ">" | "<" | ">=" | "<=", v: unknown, x: Scalar): boolean => {
  if (op === "==") return (v ?? null) === x
  if (op === "!=") return (v ?? null) !== x
  if (v === null || v === undefined || x === null) return false
  const a = typeof v === "bigint" ? Number(v) : (v as number | string)
  return op === ">" ? a > x : op === "<" ? a < x : op === ">=" ? a >= x : a <= x
}

/** The exact check for one row (`get` returns a field's value). */
export const test = (p: Predicate, get: (field: string) => unknown): boolean => {
  switch (p.op) {
    case "true":
      return true
    case "false":
      return false
    case "and":
      return p.args.every((a) => test(a, get))
    case "or":
      return p.args.some((a) => test(a, get))
    case "in":
      return p.values.includes((get(p.field) ?? null) as Scalar)
    case "nin":
      return !p.values.includes((get(p.field) ?? null) as Scalar)
    default:
      return cmp(p.op, get(p.field), p.value)
  }
}

/** Min/max of a column over some rows (a row group, a page); `nulls` when it may hold nulls. */
export interface Range {
  readonly min: unknown
  readonly max: unknown
  readonly nulls: boolean
}

/**
 * Could any row in a block with these column ranges match? `false` only when
 * the statistics prove it can't; a column without statistics can always match.
 */
export const mayMatch = (p: Predicate, range: (field: string) => Range | undefined): boolean => {
  switch (p.op) {
    case "true":
      return true
    case "false":
      return false
    case "and":
      return p.args.every((a) => mayMatch(a, range))
    case "or":
      return p.args.some((a) => mayMatch(a, range))
    default: {
      const r = range(p.field)
      if (!r || r.min === undefined || r.max === undefined || r.min === null || r.max === null) return true
      const lo = typeof r.min === "bigint" ? Number(r.min) : r.min as Scalar
      const hi = typeof r.max === "bigint" ? Number(r.max) : r.max as Scalar
      if (typeof lo !== typeof hi) return true
      const within = (x: Scalar) => x !== null && typeof x === typeof lo && x! >= lo! && x! <= hi!
      switch (p.op) {
        case "==":
          return p.value === null ? r.nulls : within(p.value)
        case "!=":
          // only a block holding one value everywhere, and no nulls, can be skipped
          return !(lo === hi && lo === p.value && !r.nulls)
        case ">":
          return p.value === null || typeof p.value !== typeof hi || hi! > p.value
        case ">=":
          return p.value === null || typeof p.value !== typeof hi || hi! >= p.value
        case "<":
          return p.value === null || typeof p.value !== typeof lo || lo! < p.value
        case "<=":
          return p.value === null || typeof p.value !== typeof lo || lo! <= p.value
        case "in":
          return p.values.some((v) => (v === null ? r.nulls : within(v)))
        case "nin":
          return !(lo === hi && p.values.includes(lo) && !r.nulls)
      }
    }
  }
}

/** hyparquet's filter object (MongoDB-style), for Page Index pruning. `undefined` when it would prune nothing. */
export const toQuery = (p: Predicate): Record<string, unknown> | undefined => {
  switch (p.op) {
    case "true":
      return undefined
    case "false":
      return { $and: [{ __never__: { $eq: 1 } }] }
    case "and": {
      const parts = p.args.map(toQuery).filter((q) => q !== undefined)
      return parts.length ? { $and: parts } : undefined
    }
    case "or": {
      const parts = p.args.map(toQuery)
      return parts.every((q) => q !== undefined) ? { $or: parts } : undefined
    }
    case "in":
      return { [p.field]: { $in: p.values } }
    case "nin":
      return { [p.field]: { $nin: p.values } }
    default: {
      const op = { "==": "$eq", "!=": "$ne", ">": "$gt", "<": "$lt", ">=": "$gte", "<=": "$lte" }[p.op]
      return { [p.field]: { [op]: p.value } }
    }
  }
}

/** One line, for logs and the report. */
export const format = (p: Predicate): string => {
  switch (p.op) {
    case "true":
    case "false":
      return p.op
    case "and":
    case "or":
      return `(${p.args.map(format).join(` ${p.op} `)})`
    case "in":
    case "nin":
      return `${p.field} ${p.op === "in" ? "in" : "not in"} [${p.values.map((v) => JSON.stringify(v)).join(", ")}]`
    default:
      return `${p.field} ${p.op} ${JSON.stringify(p.value)}`
  }
}

/** The derived-field column name a producer stores a named derivation under (`__load`), as the tiler does. */
export const derivedColumn = (field: string) => Source.derivedProperty(field)
