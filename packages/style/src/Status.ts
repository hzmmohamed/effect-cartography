/**
 * A closed set of per-feature UI states, stored in MapLibre's feature-state.
 *
 * ```ts
 * const StopStatus = Status.define("status", ["Idle", "Hovered", "Selected"])
 * Expr.match(Expr.status(stops, StopStatus), { Idle: …, Hovered: …, Selected: … })
 * runtime.setStatus(stops, "S12", StopStatus.Hovered)
 * ```
 *
 * Values are Effect `Data` tagged values, so host code can `$match` on them too.
 */
import * as Data from "effect/Data"

export type Value<Tag extends string> = { readonly _tag: Tag }

export interface Status<Tag extends string> {
  readonly _tag: "Status"
  readonly name: string
  readonly tags: ReadonlyArray<Tag>
  /** The status of a feature nobody has touched: the first tag. */
  readonly initial: Tag
}

export type Constructors<Tag extends string> = { readonly [K in Tag]: Value<K> }

const names = new WeakMap<object, string>()

/** The feature-state key a status value belongs to. */
export const nameOf = (value: Value<string>): string => {
  const name = names.get(value)
  if (name === undefined) throw new Error(`not a Status value: use the constants from Status.define`)
  return name
}

export const define = <const Tags extends readonly [string, ...Array<string>]>(
  name: string,
  tags: Tags
): Status<Tags[number]> & Constructors<Tags[number]> => {
  const ctor = Data.taggedEnum<any>() as unknown as Record<string, (a: {}) => object>
  const values = Object.fromEntries(tags.map((t) => {
    const value = ctor[t]!({})
    names.set(value, name)
    return [t, value]
  }))
  return { _tag: "Status", name, tags, initial: tags[0], ...values } as Status<Tags[number]> &
    Constructors<Tags[number]>
}
