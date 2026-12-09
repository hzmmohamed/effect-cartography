/**
 * How much runtime checking data gets on its way into the map.
 *
 * The style is type-checked at compile time no matter what. What varies is
 * whether the *data* is checked when it arrives: rows from your own typed code
 * are already proven by TypeScript, while JSON from a server is `unknown` until
 * something looks at it. Looking costs about 0.2 µs per record (11 ms per 50k
 * stops in Node), which is noise next to a one-off 700 ms MapLibre load but a
 * real share of a 100 ms budget when 50k vehicles update at 10 Hz.
 *
 * So the level is a service in the Effect context, not an argument: call sites
 * (`Runtime.load`) stay the same, and an app provides `Full` in development and
 * `Sampled` or `HashMatch` in production.
 *
 *   | level     | what is checked                         | check used            |
 *   |-----------|-----------------------------------------|-----------------------|
 *   | Full      | every record                            | `is`, or `decode`*    |
 *   | Sampled   | a deterministic sample (`rate`, `seed`) | `is`                  |
 *   | HashMatch | nothing if the envelope's hash matches, | `is`, or `decode`*    |
 *   |           | otherwise every record (= Full)         |                       |
 *   | Trusted   | nothing                                 | none                  |
 *
 * `Schema.is` is the check whenever the schema's wire form *is* its type (no
 * transformations: plain strings, numbers, literals, structs of those). It
 * answers yes/no and a passing record goes to MapLibre as it is, with no new
 * objects. The issue is only built, with `decodeUnknownSync`, for records that
 * fail, to say why. Measured honestly, `is` is not faster than `decode` in
 * Effect 4.2 (both ≈ 0.2 µs per 6-field record); the win from levels comes from
 * checking fewer records, not from a cheaper check.
 *
 * *If the schema transforms (e.g. `NumberFromString`), every record has to go
 * through `decode` to produce the typed value, so Sampled and HashMatch can't
 * skip anything and behave as Full, and the report says so.
 */
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import type * as SchemaAST from "effect/SchemaAST"
import type { Feature } from "./Runtime.ts"
import type { AnySource, PropertiesOf } from "./Source.ts"
import { schemaHash } from "./Source.ts"

// ── levels ───────────────────────────────────────────────────────────────────

/** Check every record. The default. */
export interface Full {
  readonly _tag: "Full"
}
/** Check a deterministic sample: about `rate × n` records, chosen by `seed`. */
export interface Sampled {
  readonly _tag: "Sampled"
  readonly rate: number
  readonly seed: number
}
/** Skip checks when the payload is an envelope whose schema hash equals ours; otherwise Full. */
export interface HashMatch {
  readonly _tag: "HashMatch"
}
/** No runtime check: the caller vouches for the data. */
export interface Trusted {
  readonly _tag: "Trusted"
}
export type Level = Full | Sampled | HashMatch | Trusted

export const Full: Full = { _tag: "Full" }
export const Trusted: Trusted = { _tag: "Trusted" }
export const HashMatch: HashMatch = { _tag: "HashMatch" }
export const Sampled = (options: { readonly rate: number; readonly seed?: number }): Sampled => {
  if (!(options.rate > 0 && options.rate <= 1)) throw new RangeError(`sample rate must be in (0, 1], got ${options.rate}`)
  return { _tag: "Sampled", rate: options.rate, seed: options.seed ?? 1 }
}

export const label = (level: Level): string =>
  level._tag === "Sampled" ? `Sampled ${+(level.rate * 100).toFixed(2)}%` : level._tag

/**
 * The level in force. A `Context.Reference`, so it defaults to `Full` and an app
 * overrides it once, at the edge:
 *
 *   program.pipe(Effect.provideService(Validation.Validation, Validation.Trusted))
 *   // or, with layers: Validation.layer(import.meta.env.DEV ? Validation.Full : Validation.HashMatch)
 */
export const Validation: Context.Reference<Level> = Context.Reference<Level>("@stagemap/style/Validation", {
  defaultValue: () => Full
})

export const layer = (level: Level): Layer.Layer<never> => Layer.succeed(Validation, level)

// ── payloads ─────────────────────────────────────────────────────────────────

/**
 * Features stamped with the hash of the schema they were produced against.
 * Made where the data is made (`Source.envelope`), checked where it lands.
 */
export interface Envelope<P> {
  readonly schema: string
  readonly features: ReadonlyArray<Feature<P>>
}

/** One failing record: its index in the payload and the Schema's own message. */
export interface Issue {
  readonly index: number
  readonly message: string
}

/**
 * Data that didn't match its source's Schema. `index` and `message` describe the
 * first failure (`-1` when the payload itself has the wrong shape); `issues`
 * keeps up to `maxIssues` of them, and `failed` counts all of them among the
 * records that were checked.
 */
export class DataError extends Data.TaggedError("DataError")<{
  readonly source: string
  readonly index: number
  readonly message: string
  readonly issues: ReadonlyArray<Issue>
  readonly failed: number
  readonly checked: number
  readonly level: Level["_tag"]
}> {}

/** What a check did, for logs and the demo's readout. */
export interface Report {
  readonly level: Level["_tag"]
  /** How many records were checked out of `total`. */
  readonly checked: number
  readonly total: number
  /** Time spent checking (and decoding, if the schema transforms), in ms. */
  readonly ms: number
  /** Which check ran: `is` (yes/no), `decode` (builds typed values), or none. */
  readonly check: "is" | "decode" | "none"
  /** Set when the level asked for less than it got, and why (hash mismatch, transforming schema). */
  readonly fellBack?: string
}

export interface Checked<P> {
  readonly features: ReadonlyArray<Feature<P>>
  readonly report: Report
}

const maxIssues = 20

/**
 * Check `input` (an array of features, or an `Envelope`) against `source`'s
 * Schema at `level`. Pure apart from reading the clock, so it works without a map
 * (servers, workers, benchmarks); `Runtime.load` wraps it in an Effect that
 * reads the level from context.
 */
export const check = <Src extends AnySource>(
  source: Src,
  input: unknown,
  level: Level
): { readonly _tag: "Ok"; readonly value: Checked<PropertiesOf<Src>> } | { readonly _tag: "Err"; readonly error: DataError } => {
  const t0 = performance.now()
  const fail = (index: number, message: string, rest: Partial<Pick<DataError, "issues" | "failed" | "checked">> = {}) => ({
    _tag: "Err" as const,
    error: new DataError({
      source: source.id,
      index,
      message,
      issues: rest.issues ?? [{ index, message }],
      failed: rest.failed ?? 1,
      checked: rest.checked ?? 0,
      level: level._tag
    })
  })

  // The payload's shape is checked at every level: it's O(1) and a wrong one
  // would otherwise surface as a MapLibre error far from its cause.
  let features: ReadonlyArray<unknown>
  let incoming: string | undefined
  if (Array.isArray(input)) features = input
  else if (isEnvelope(input)) {
    features = input.features
    incoming = input.schema
  } else return fail(-1, "expected an array of features or { schema, features }")

  const n = features.length
  const plan = planFor(source, level, incoming)
  const ok = (checked: number, out: ReadonlyArray<unknown> = features) => ({
    _tag: "Ok" as const,
    value: {
      features: out as ReadonlyArray<Feature<PropertiesOf<Src>>>,
      report: {
        level: level._tag,
        checked,
        total: n,
        ms: performance.now() - t0,
        check: checked === 0 ? "none" : plan.check,
        ...(plan.fellBack ? { fellBack: plan.fellBack } : {})
      } satisfies Report
    }
  })
  if (plan.indices === "none") return ok(0)

  const issues: Array<Issue> = []
  let failed = 0
  let checked = 0
  const reject = (index: number, message: string) => {
    failed++
    if (issues.length < maxIssues) issues.push({ index, message })
  }

  if (plan.check === "decode") {
    // Every record, producing new typed properties.
    const decode = Schema.decodeUnknownSync(source.schema as Schema.Codec<unknown, unknown>, { errors: "all" })
    const out: Array<unknown> = new Array(n)
    for (let i = 0; i < n; i++) {
      const f = features[i]
      checked++
      if (!isFeatureShape(f)) {
        reject(i, "expected a feature with geometry and properties")
        continue
      }
      try {
        out[i] = { geometry: f.geometry, properties: decode(f.properties) }
      } catch (e) {
        reject(i, messageOf(e))
      }
    }
    return failed ? fail(issues[0]!.index, issues[0]!.message, { issues, failed, checked }) : ok(checked, out)
  }

  const is = guardFor(source)
  const visit = (i: number) => {
    const f = features[i]
    checked++
    if (!isFeatureShape(f)) reject(i, "expected a feature with geometry and properties")
    else if (!is(f.properties)) reject(i, explain(source, f.properties))
  }
  if (plan.indices === "all") for (let i = 0; i < n; i++) visit(i)
  else for (const i of sampleIndices(n, plan.indices.rate, plan.indices.seed)) visit(i)

  return failed ? fail(issues[0]!.index, issues[0]!.message, { issues, failed, checked }) : ok(checked)
}

// ── internals ────────────────────────────────────────────────────────────────

interface Plan {
  readonly indices: "all" | "none" | { readonly rate: number; readonly seed: number }
  readonly check: "is" | "decode"
  readonly fellBack?: string
}

/** Decide what to check before touching any record, so the policy is in one place. */
const planFor = (source: AnySource, level: Level, incoming: string | undefined): Plan => {
  const transforms = hasTransformation(source.schema.ast)
  const check = transforms ? "decode" : "is"
  switch (level._tag) {
    case "Trusted":
      return { indices: "none", check }
    case "Full":
      return { indices: "all", check }
    case "Sampled":
      return transforms
        ? { indices: "all", check, fellBack: "schema transforms values, so every record is decoded" }
        : { indices: { rate: level.rate, seed: level.seed }, check }
    case "HashMatch": {
      const ours = schemaHash(source)
      if (incoming === undefined) return { indices: "all", check, fellBack: "no envelope, so no hash to compare" }
      if (incoming !== ours) return { indices: "all", check, fellBack: `schema hash ${incoming} ≠ ours ${ours}` }
      if (transforms) return { indices: "all", check, fellBack: "schema transforms values, so every record is decoded" }
      return { indices: "none", check }
    }
  }
}

const isEnvelope = (u: unknown): u is { schema: string; features: ReadonlyArray<unknown> } =>
  typeof u === "object" && u !== null && typeof (u as any).schema === "string" && Array.isArray((u as any).features)

const isFeatureShape = (f: unknown): f is { geometry: Feature<unknown>["geometry"]; properties: unknown } =>
  typeof f === "object" && f !== null &&
  typeof (f as any).geometry === "object" && (f as any).geometry !== null && typeof (f as any).geometry.type === "string" &&
  "properties" in f

const guards = new WeakMap<AnySource, (u: unknown) => boolean>()
const guardFor = (source: AnySource) => {
  let g = guards.get(source)
  if (!g) guards.set(source, (g = Schema.is(source.schema as Schema.Codec<unknown, unknown>) as (u: unknown) => boolean))
  return g
}

/** Only runs for records that already failed `is`: builds the Schema's message for them. */
const explain = (source: AnySource, properties: unknown): string => {
  try {
    Schema.decodeUnknownSync(source.schema as Schema.Codec<unknown, unknown>, { errors: "all" })(properties)
    return "rejected by the schema"
  } catch (e) {
    return messageOf(e)
  }
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Whether decoding changes values anywhere in the AST (so `is` can't stand in for `decode`). */
export const hasTransformation = (ast: SchemaAST.AST): boolean => {
  const seen = new Set<unknown>()
  const walk = (node: any): boolean => {
    if (!node || typeof node !== "object" || seen.has(node)) return false
    seen.add(node)
    if (node.encoding !== undefined) return true
    const kids: Array<unknown> = [
      ...(node.propertySignatures ?? []).map((p: any) => p.type),
      ...(node.indexSignatures ?? []).flatMap((s: any) => [s.parameter, s.type]),
      ...(node.types ?? []),
      ...(node.elements ?? []),
      ...(node.rest ?? []),
      ...(node.typeParameters ?? []),
      ...(node.parts ?? [])
    ]
    if (typeof node.thunk === "function") kids.push(node.thunk())
    return kids.some(walk)
  }
  return walk(ast)
}

/**
 * The indices a `Sampled` level checks: ascending, deterministic in (`n`, `rate`,
 * `seed`), each index included with probability `rate`. Geometric skips make it
 * O(rate × n) rather than one random draw per record.
 */
export const sampleIndices = (n: number, rate: number, seed: number): Array<number> => {
  if (rate >= 1) return Array.from({ length: n }, (_, i) => i)
  const rand = mulberry32(seed)
  const logq = Math.log(1 - rate)
  const out: Array<number> = []
  for (let i = Math.floor(Math.log(1 - rand()) / logq); i < n; i += 1 + Math.floor(Math.log(1 - rand()) / logq)) out.push(i)
  return out
}

const mulberry32 = (seed: number) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
