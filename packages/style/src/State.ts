/**
 * App state that styles can read (`Expr.state`). Each key carries a Schema, so
 * values set at runtime are checked, and a default, so the style is valid
 * before the app sets anything. Compiles to the style's root `state` block and
 * `["global-state", name]`.
 */
import type * as Schema from "effect/Schema"

export interface StateKey<Name extends string, A> {
  readonly _tag: "StateKey"
  readonly name: Name
  readonly schema: Schema.Codec<A, any>
  readonly initial: A
}

export const key = <const Name extends string, A>(
  name: Name,
  schema: Schema.Codec<A, any>,
  initial: NoInfer<A>
): StateKey<Name, A> => ({ _tag: "StateKey", name, schema, initial })
