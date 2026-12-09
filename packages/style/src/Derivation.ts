/**
 * Named derivations: a host-computed field that can run in another process.
 *
 * `Source.derive(stops, "load", fn)` captures a closure, which is fine when the
 * page that compiles the style also loads the data. A tile server or a Web
 * Worker never sees that closure. A named derivation registers the function
 * under a key, with Schemas for what it reads and what it returns:
 *
 * ```ts
 * export const load = Derivation.named(stops, "load", {
 *   input: Schema.Struct({ riders: Schema.Number, capacity: Schema.Number }),
 *   output: Schema.Number,
 *   fn: (s) => s.riders / s.capacity
 * })
 * ```
 *
 * Both sides import the module that defines it (the registration is a side
 * effect of that import), so a serialized plan can say `{ name: "stops.load" }`
 * and the other side runs the same function. The expression is an ordinary
 * `Expr`, so local use (`Runtime.setData`) is unchanged.
 */
import * as Data from "effect/Data"
import * as Schema from "effect/Schema"
import * as Expr from "./Expr.ts"
import type { Source } from "./Source.ts"

export class DerivationError extends Data.TaggedError("DerivationError")<{
  readonly name: string
  readonly message: string
}> {}

export interface Definition<I, A> {
  /** `<source>.<field>`: the name a plan uses to refer to it. */
  readonly name: string
  readonly source: string
  readonly field: string
  /** The properties it reads. Other processes decode features with it before calling `fn`. */
  readonly input: Schema.Codec<I, any>
  readonly output: Schema.Codec<A, any>
  readonly fn: (input: I) => A
}

const registry = new Map<string, Definition<any, any>>()

/** The registry key of a derivation. */
export const nameOf = (source: string, field: string) => `${source}.${field}`

/**
 * Define and register a derivation. `input` must describe a subset of the
 * source's properties with the same types (`P extends I`), so a derivation that
 * reads a field the source doesn't have is a type error.
 *
 * Re-registering a name replaces the earlier entry (module hot reload does
 * this); two live definitions sharing a name is a bug the compiler reports.
 */
export const named = <S extends string, P extends I, I, A>(
  source: Source<S, P>,
  field: string,
  options: {
    readonly input: Schema.Codec<I, any>
    readonly output: Schema.Codec<A, any>
    readonly fn: (input: I) => A
  }
): Expr.Expr<A, `feature:${S}`> => {
  const name = nameOf(source.id, field)
  registry.set(name, { name, source: source.id, field, ...options })
  // Locally the closure runs as-is: the data was checked by the source Schema already.
  return Expr.make({ _tag: "Derived", source: source.id, field, fn: options.fn, name })
}

export const lookup = (name: string): Definition<unknown, unknown> | undefined => registry.get(name)

/** All registered names, for error messages and the demo's readouts. */
export const names = (): ReadonlyArray<string> => [...registry.keys()].sort()

/**
 * The function to run for a name in a process that only has the name: it
 * decodes the feature's properties with the input Schema (so bad data fails
 * here, with the derivation's name, not as `NaN` in a tile) and checks the
 * result against the output Schema.
 */
export const resolve = (name: string): (properties: unknown) => unknown => {
  const def = registry.get(name)
  if (!def) {
    throw new DerivationError({
      name,
      message: `no derivation named "${name}" is registered here (registered: ${names().join(", ") || "none"}); ` +
        `import the module that defines it`
    })
  }
  const decode = Schema.decodeUnknownSync(def.input)
  const isOutput = Schema.is(def.output as Schema.Codec<unknown, any>)
  return (properties) => {
    let input: unknown
    try {
      input = decode(properties)
    } catch (e) {
      throw new DerivationError({ name, message: `input does not match: ${String(e)}` })
    }
    const out = def.fn(input)
    if (!isOutput(out)) throw new DerivationError({ name, message: `returned ${JSON.stringify(out)}, not its output type` })
    return out
  }
}
