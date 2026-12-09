/**
 * Design tokens as an Effect service. Styles reference tokens
 * (`Expr.theme("accent")`); the compiler asks for a `Theme` in its context, so
 * switching theme is providing a different service, not editing a style.
 */
import * as Context from "effect/Context"
import type { Color } from "./Expr.ts"

export interface Palette {
  readonly paper: Color
  readonly land: Color
  readonly water: Color
  readonly ink: Color
  readonly muted: Color
  readonly accent: Color
  readonly warning: Color
  readonly halo: Color
}

export class Theme extends Context.Service<Theme, Palette>()("stagemap/Theme") {}

/** Build a variant from a base palette: themes are values, so they compose. */
export const extend = (base: Palette, overrides: Partial<Palette>): Palette => ({ ...base, ...overrides })
