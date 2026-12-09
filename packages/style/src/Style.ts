/**
 * A style is an immutable value: an ordered list of layers plus the options a
 * MapLibre style needs. Sources are not declared separately; they're collected
 * from the layers that use them, so a layer can't point at a missing source.
 *
 * Every combinator is pipeable and the layer ids are tracked in the type, so
 * anchors like `insertBefore("labels", …)` are checked.
 */
import type { SourceSpecification, StyleSpecification } from "@maplibre/maplibre-gl-style-spec"
import { dual } from "effect/Function"
import { pipeArguments, type Pipeable } from "effect/Pipeable"
import * as Expr from "./Expr.ts"
import type { Dep, Value } from "./Expr.ts"
import type { Node } from "./internal/node.ts"
import {
  type AnyLayer,
  type BackgroundProps,
  type CircleProps,
  defaults,
  type FillProps,
  type Layer,
  type LayerType,
  type LineProps,
  opacityProperties,
  properties,
  type SymbolProps
} from "./Layer.ts"

export interface Style<out L extends string = string> extends Pipeable {
  readonly _tag: "Style"
  readonly layers: ReadonlyArray<AnyLayer>
  /** Sources carried by imported JSON layers. */
  readonly rawSources: Readonly<Record<string, SourceSpecification>>
  readonly glyphs: string | undefined
  readonly sprite: StyleSpecification["sprite"] | undefined
  /** phantom: the layer ids */ readonly _L?: L
}

export type IdsOf<S> = S extends Style<infer L> ? L : never

const StyleProto: Pipeable = {
  pipe() {
    return pipeArguments(this, arguments)
  }
} as Pipeable

const make_ = <L extends string>(fields: Omit<Style<L>, "_tag" | "pipe" | "_L">): Style<L> =>
  Object.assign(Object.create(StyleProto), { _tag: "Style", ...fields })

export const empty: Style<never> = make_({ layers: [], rawSources: {}, glyphs: undefined, sprite: undefined })

/** Layers are drawn in argument order, bottom first. */
export const make = <const Ls extends ReadonlyArray<AnyLayer>>(...layers: Ls): Style<Ls[number]["id"]> =>
  make_({ layers, rawSources: {}, glyphs: undefined, sprite: undefined })

/** Import style JSON (a basemap, or legacy hand-written layers) as a Style. */
export const fromJSON = (spec: StyleSpecification): Style<string> =>
  make_({
    layers: spec.layers.map((l) => ({ _tag: "RawLayer", id: l.id, spec: l })),
    rawSources: spec.sources,
    glyphs: spec.glyphs,
    sprite: spec.sprite
  })

export const withGlyphs: {
  (url: string): <L extends string>(self: Style<L>) => Style<L>
  <L extends string>(self: Style<L>, url: string): Style<L>
} = dual(2, <L extends string>(self: Style<L>, url: string): Style<L> => make_({ ...self, glyphs: url }))

export const ids = <L extends string>(self: Style<L>): ReadonlyArray<L> => self.layers.map((l) => l.id as L)

// ── monoid ───────────────────────────────────────────────────────────────────

/** Draw `that` on top of `self`. `Style.empty` is the identity. */
export const concat: {
  <L2 extends string>(that: Style<L2>): <L1 extends string>(self: Style<L1>) => Style<L1 | L2>
  <L1 extends string, L2 extends string>(self: Style<L1>, that: Style<L2>): Style<L1 | L2>
} = dual(2, (self: Style, that: Style): Style =>
  make_({
    layers: [...self.layers, ...that.layers],
    rawSources: { ...self.rawSources, ...that.rawSources },
    glyphs: that.glyphs ?? self.glyphs,
    sprite: that.sprite ?? self.sprite
  }))

export const concatAll = <const Ss extends ReadonlyArray<Style<string>>>(...styles: Ss): Style<IdsOf<Ss[number]>> =>
  styles.reduce<Style<string>>((acc, s) => concat(acc, s), empty) as Style<IdsOf<Ss[number]>>

/** Insert `that` directly below the layer `anchor` (e.g. under a basemap's labels). */
export const insertBefore: {
  <L1 extends string, L2 extends string>(
    anchor: NoInfer<L1>,
    that: Style<L2>
  ): (self: Style<L1>) => Style<L1 | L2>
  <L1 extends string, L2 extends string>(self: Style<L1>, anchor: NoInfer<L1>, that: Style<L2>): Style<L1 | L2>
} = dual(3, (self: Style, anchor: string, that: Style): Style => {
  const at = self.layers.findIndex((l) => l.id === anchor)
  if (at < 0) throw new Error(`insertBefore: no layer "${anchor}"`)
  return make_({
    ...self,
    layers: [...self.layers.slice(0, at), ...that.layers, ...self.layers.slice(at)],
    rawSources: { ...self.rawSources, ...that.rawSources }
  })
})

export const remove: {
  <L extends string, R extends L>(id: R): (self: Style<L>) => Style<Exclude<L, R>>
  <L extends string, R extends L>(self: Style<L>, id: R): Style<Exclude<L, R>>
} = dual(2, (self: Style, id: string): Style => make_({ ...self, layers: self.layers.filter((l) => l.id !== id) }))

// ── traversals ───────────────────────────────────────────────────────────────

/** Transform every layer (imported JSON layers pass through untouched). */
export const mapLayers: {
  (f: (layer: Layer<string>) => Layer<string>): <L extends string>(self: Style<L>) => Style<L>
  <L extends string>(self: Style<L>, f: (layer: Layer<string>) => Layer<string>): Style<L>
} = dual(2, (self: Style, f: (layer: Layer<string>) => Layer<string>): Style =>
  make_({ ...self, layers: self.layers.map((l) => (l._tag === "Layer" ? f(l) : l)) }))

type PropsOf<T extends LayerType> = T extends "circle" ? CircleProps<string>
  : T extends "line" ? LineProps<string>
  : T extends "fill" ? FillProps<string>
  : T extends "symbol" ? SymbolProps<string>
  : BackgroundProps
type PropName<T extends LayerType> = Exclude<keyof PropsOf<T>, "filter" | "visibleWhen" | "minzoom" | "maxzoom">

/**
 * Rewrite one property on every layer of a type, e.g. thicken all lines:
 * `Style.mapProperty("line", "width", (w) => Expr.mul(w, 1.5))`.
 * Works on zoom curves too: the compiler pushes the change into each stop.
 */
export const mapProperty: {
  <T extends LayerType>(
    type: T,
    name: PropName<T>,
    f: (value: Expr.Expr<any, Dep>) => Value<any, Dep>
  ): <L extends string>(self: Style<L>) => Style<L>
  <L extends string, T extends LayerType>(
    self: Style<L>,
    type: T,
    name: PropName<T>,
    f: (value: Expr.Expr<any, Dep>) => Value<any, Dep>
  ): Style<L>
} = dual(4, (self: Style, type: LayerType, name: string, f: (v: Expr.Expr<any, Dep>) => Value<any, Dep>): Style => {
  const [section, key] = properties[type][name]!
  return mapLayers(self, (layer) => {
    if (layer.type !== type) return layer
    const current = layer[section][key] ?? (key in defaults ? Expr.lit(defaults[key]).node : undefined)
    if (!current) return layer
    return { ...layer, [section]: { ...layer[section], [key]: Expr.toNode(f(Expr.make(current))) } }
  })
})

const and = (a: Node | undefined, b: Node): Node => (a ? { _tag: "Call", op: "all", args: [a, b] } : b)

/**
 * Treat a set of layers as one unit: fade it, gate it on state, or give it a
 * minimum zoom. Pushed down into each layer at compile time; MapLibre has no
 * layer groups.
 */
export const group: {
  (options: GroupOptions): <L extends string>(self: Style<L>) => Style<L>
  <L extends string>(self: Style<L>, options: GroupOptions): Style<L>
} = dual(2, (self: Style, options: GroupOptions): Style =>
  mapLayers(self, (layer) => {
    let next = layer
    if (options.visibleWhen !== undefined) {
      next = { ...next, visibleWhen: and(next.visibleWhen, Expr.toNode(options.visibleWhen)) }
    }
    if (options.opacity !== undefined) {
      const k = Expr.toNode(options.opacity)
      const paint = { ...next.paint }
      for (const key of opacityProperties[next.type]) {
        paint[key] = { _tag: "Call", op: "*", args: [paint[key] ?? Expr.lit(defaults[key] ?? 1).node, k] }
      }
      next = { ...next, paint }
    }
    if (options.minzoom !== undefined) {
      next = { ...next, minzoom: Math.max(next.minzoom ?? 0, options.minzoom) }
    }
    return next
  }))

export interface GroupOptions {
  readonly visibleWhen?: Value<boolean, "zoom" | "state">
  readonly opacity?: Value<number, "zoom" | "state">
  readonly minzoom?: number
}
