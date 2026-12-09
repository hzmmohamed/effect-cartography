/**
 * How far zoom-dependent sizes are off on a renderer that only draws discrete
 * zoom levels.
 *
 * MapLibre evaluates `interpolate(zoom, …)` every frame. A renderer that keeps
 * one level's geometry and scales it (PocketJS's world transform, a cooked or
 * pre-rendered tile pyramid) shows `v(level) · 2^(z − level)` instead of
 * `v(z)`: a size the style wants to grow by a quarter between z12 and z13
 * doubles. A renderer that holds screen sizes between levels shows `v(level)`.
 * PocketJS toy 1 measured 56–62% for the demo style at level 12
 * (docs/pocketjs.md); this module computes the same figure from the style.
 *
 *   error(z) = | shown(z) / v(z) − 1 |   for z in [level, level + step]
 *
 * The end of the interval is included as the limit from the left, so the
 * reported worst is the supremum (just before the next level takes over), a
 * little above what a sampled run that stops at `level + 0.95` sees.
 */
import * as Evaluate from "./Evaluate.ts"
import { deps, type Node } from "./internal/node.ts"
import type { Layer } from "./Layer.ts"
import type { Style } from "./Style.ts"

/** `scale`: the level is drawn scaled by 2^(z − level). `hold`: sizes stay at the level's value. */
export type Mode = "scale" | "hold"

export interface Options {
  /** First and last level drawn, e.g. `[10, 16]`: levels are `from, from + step, …` below `to`. */
  readonly levels: readonly [from: number, to: number]
  /** Distance between drawn levels (1: integer levels; 0.5: half-levels). Default 1. */
  readonly step?: number
  readonly mode?: Mode
  /** Points evaluated per interval. Default 20. */
  readonly samples?: number
  /** Properties of one representative feature per source id, for sizes that read feature fields. */
  readonly features?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
}

export interface LevelError {
  readonly level: number
  /** Worst relative error inside the interval (0.62 = 62% too large or too small). */
  readonly worst: number
  /** Where it happens. */
  readonly at: number
}

export interface PropertyError {
  readonly layer: string
  readonly property: string
  readonly worst: number
  readonly at: number
  readonly levels: ReadonlyArray<LevelError>
}

/** Relative error at zoom `z` for a level drawn at `level`. */
export const errorAt = (node: Node, level: number, z: number, mode: Mode, properties: Readonly<Record<string, unknown>> = {}): number | undefined => {
  const v = (zoom: number) => Evaluate.node(node, { zoom, properties })
  const base = v(level)
  const wanted = v(z)
  if (typeof base !== "number" || typeof wanted !== "number" || !(wanted > 0)) return undefined
  const shown = mode === "scale" ? base * 2 ** (z - level) : base
  return Math.abs(shown / wanted - 1)
}

/** Numeric sizes whose value changes with zoom. Colours and opacities are left out: a bitmap doesn't scale them. */
const sizeLike = /(radius|width|size|offset|gap-width|blur|translate)$/

/** Every zoom-dependent size in the style, with its worst error per level. */
export const compute = (style: Style<string>, options: Options): ReadonlyArray<PropertyError> => {
  const step = options.step ?? 1
  const mode = options.mode ?? "scale"
  const n = options.samples ?? 20
  const [from, to] = options.levels
  const out: Array<PropertyError> = []
  const layers = style.layers.filter((l): l is Layer<string> => l._tag === "Layer")
  for (const layer of layers) {
    const properties = layer.source ? options.features?.[layer.source.id] ?? {} : {}
    for (const [property, node] of [...Object.entries(layer.paint), ...Object.entries(layer.layout)]) {
      if (!sizeLike.test(property) || !deps(node).has("zoom")) continue
      const levels: Array<LevelError> = []
      for (let level = from; level < to - 1e-9; level += step) {
        let worst = 0
        let at = level
        for (let i = 0; i <= n; i++) {
          const z = level + (step * i) / n
          const e = errorAt(node, level, z, mode, properties)
          if (e !== undefined && e > worst) [worst, at] = [e, z]
        }
        levels.push({ level, worst, at })
      }
      const top = levels.reduce((m, l) => (l.worst > m.worst ? l : m), { level: from, worst: 0, at: from })
      out.push({ layer: layer.id, property, worst: top.worst, at: top.at, levels })
    }
  }
  return out
}
