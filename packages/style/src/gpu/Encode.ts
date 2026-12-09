/**
 * How values that aren't numbers reach a shader: as floats.
 *
 * - a string gets a dictionary code, `STRING_BASE + i`, shared by literals in
 *   the shader, field values, state values and status tags, so `==` and
 *   `match` compare codes;
 * - `null` (and a missing field) is `NULL`, a sentinel no real value takes;
 * - a boolean is 1 or 0.
 *
 * Codes are exact in a float32 up to 2^24, so a layer can meet 8 million
 * distinct strings. Numbers at or above `STRING_BASE` compared with strings
 * could collide; the expression types only compare like with like.
 */
import * as Color from "../internal/color.ts"
import type { RGBA } from "./Ir.ts"

export const NULL = -1e30
export const STRING_BASE = 8_388_608

/** String → code. Compile time fills it with the literals; the runtime extends a copy with data and state values. */
export class Dictionary {
  readonly codes: Map<string, number>
  constructor(entries: Iterable<readonly [string, number]> = []) {
    this.codes = new Map(entries)
  }
  code(s: string): number {
    let c = this.codes.get(s)
    if (c === undefined) this.codes.set(s, (c = STRING_BASE + this.codes.size))
    return c
  }
  clone(): Dictionary {
    return new Dictionary(this.codes)
  }
}

export const encode = (dict: Dictionary, v: unknown): number => {
  if (v === null || v === undefined) return NULL
  if (typeof v === "number") return v
  if (typeof v === "boolean") return v ? 1 : 0
  if (typeof v === "string") return dict.code(v)
  return Number.NaN
}

/** A CSS colour → straight-alpha RGBA in 0..1. Unknown or missing colours are transparent black. */
export const rgba = (v: unknown): RGBA => {
  if (typeof v !== "string") return [0, 0, 0, 0]
  try {
    const [r, g, b, a] = Color.parse(v)
    return [r / 255, g / 255, b / 255, a]
  } catch {
    return [0, 0, 0, 0]
  }
}
