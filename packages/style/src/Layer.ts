/**
 * Layers with readable property names (`radius`, not `circle-radius`) whose
 * types encode what each property may depend on:
 *
 * - paint properties accept zoom, feature fields, status and app state;
 * - layout properties and filters reject state and status (they would re-tile);
 * - feature fields must come from the layer's own source.
 *
 * `visibleWhen` is the cost-aware filter: the compiler turns it into a real
 * filter when it only reads feature data, and into a paint-only opacity switch
 * when it reads state, so toggling it never rebuilds tiles.
 */
import type { LayerSpecification } from "@maplibre/maplibre-gl-style-spec"
import * as Expr from "./Expr.ts"
import type { Color, Dep, LayoutDep, PaintDep, Value } from "./Expr.ts"
import type { Node } from "./internal/node.ts"
import type { Fields, Source } from "./Source.ts"

export type LayerType = "circle" | "line" | "fill" | "symbol" | "background"

export interface Layer<Id extends string = string> {
  readonly _tag: "Layer"
  readonly id: Id
  readonly type: LayerType
  readonly source: Source<string, any> | undefined
  /** Keyed by MapLibre property name. */
  readonly paint: Readonly<Record<string, Node>>
  readonly layout: Readonly<Record<string, Node>>
  readonly filter: Node | undefined
  readonly visibleWhen: Node | undefined
  readonly minzoom: number | undefined
  readonly maxzoom: number | undefined
}

/** A layer imported verbatim from style JSON (e.g. a basemap). */
export interface RawLayer<Id extends string = string> {
  readonly _tag: "RawLayer"
  readonly id: Id
  readonly spec: LayerSpecification
}

export type AnyLayer = Layer<string> | RawLayer<string>

interface Common<S extends string> {
  /** A hard filter: features that fail it are not in the tiles at all. */
  readonly filter?: Value<boolean, LayoutDep<S>>
  /** Show features only when true; may read app state at no re-tiling cost. */
  readonly visibleWhen?: Value<boolean, PaintDep<S>>
  readonly minzoom?: number
  readonly maxzoom?: number
}

type P<A, S extends string> = Value<A, PaintDep<S>>
type L<A, S extends string> = Value<A, LayoutDep<S>>

export interface CircleProps<S extends string> extends Common<S> {
  readonly radius?: P<number, S>
  readonly color?: P<Color, S>
  readonly opacity?: P<number, S>
  readonly blur?: P<number, S>
  readonly strokeWidth?: P<number, S>
  readonly strokeColor?: P<Color, S>
  readonly strokeOpacity?: P<number, S>
  readonly sortKey?: L<number, S>
}

export interface LineProps<S extends string> extends Common<S> {
  readonly color?: P<Color, S>
  readonly width?: P<number, S>
  readonly opacity?: P<number, S>
  readonly blur?: P<number, S>
  readonly offset?: P<number, S>
  readonly gapWidth?: P<number, S>
  readonly dasharray?: ReadonlyArray<number>
  readonly cap?: "butt" | "round" | "square"
  readonly join?: "bevel" | "round" | "miter"
  readonly sortKey?: L<number, S>
}

export interface FillProps<S extends string> extends Common<S> {
  readonly color?: P<Color, S>
  readonly opacity?: P<number, S>
  readonly outlineColor?: P<Color, S>
  readonly sortKey?: L<number, S>
}

export interface SymbolProps<S extends string> extends Common<S> {
  readonly text?: L<string, S>
  readonly textSize?: L<number, S>
  readonly font?: ReadonlyArray<string>
  readonly textOffset?: readonly [number, number]
  readonly textAnchor?: "center" | "left" | "right" | "top" | "bottom"
  readonly placement?: "point" | "line"
  readonly allowOverlap?: boolean
  readonly textColor?: P<Color, S>
  readonly haloColor?: P<Color, S>
  readonly haloWidth?: P<number, S>
  readonly textOpacity?: P<number, S>
}

export interface BackgroundProps {
  readonly color?: Value<Color, "zoom">
  readonly opacity?: Value<number, "zoom">
}

type Spec = Readonly<Record<string, readonly ["paint" | "layout", string]>>

/** Readable name → [section, MapLibre name]. */
export const properties: Readonly<Record<LayerType, Spec>> = {
  circle: {
    radius: ["paint", "circle-radius"],
    color: ["paint", "circle-color"],
    opacity: ["paint", "circle-opacity"],
    blur: ["paint", "circle-blur"],
    strokeWidth: ["paint", "circle-stroke-width"],
    strokeColor: ["paint", "circle-stroke-color"],
    strokeOpacity: ["paint", "circle-stroke-opacity"],
    sortKey: ["layout", "circle-sort-key"]
  },
  line: {
    color: ["paint", "line-color"],
    width: ["paint", "line-width"],
    opacity: ["paint", "line-opacity"],
    blur: ["paint", "line-blur"],
    offset: ["paint", "line-offset"],
    gapWidth: ["paint", "line-gap-width"],
    dasharray: ["paint", "line-dasharray"],
    cap: ["layout", "line-cap"],
    join: ["layout", "line-join"],
    sortKey: ["layout", "line-sort-key"]
  },
  fill: {
    color: ["paint", "fill-color"],
    opacity: ["paint", "fill-opacity"],
    outlineColor: ["paint", "fill-outline-color"],
    sortKey: ["layout", "fill-sort-key"]
  },
  symbol: {
    text: ["layout", "text-field"],
    textSize: ["layout", "text-size"],
    font: ["layout", "text-font"],
    textOffset: ["layout", "text-offset"],
    textAnchor: ["layout", "text-anchor"],
    placement: ["layout", "symbol-placement"],
    allowOverlap: ["layout", "text-allow-overlap"],
    textColor: ["paint", "text-color"],
    haloColor: ["paint", "text-halo-color"],
    haloWidth: ["paint", "text-halo-width"],
    textOpacity: ["paint", "text-opacity"]
  },
  background: {
    color: ["paint", "background-color"],
    opacity: ["paint", "background-opacity"]
  }
}

/** Paint properties a paint-only `visibleWhen` multiplies, with their defaults. */
export const opacityProperties: Readonly<Record<LayerType, ReadonlyArray<string>>> = {
  circle: ["circle-opacity", "circle-stroke-opacity"],
  line: ["line-opacity"],
  fill: ["fill-opacity"],
  symbol: ["text-opacity", "icon-opacity"],
  background: ["background-opacity"]
}

/** Defaults the traversal helpers need when a property is unset. */
export const defaults: Readonly<Record<string, unknown>> = {
  "circle-radius": 5,
  "circle-opacity": 1,
  "circle-stroke-opacity": 1,
  "circle-stroke-width": 0,
  "line-width": 1,
  "line-opacity": 1,
  "fill-opacity": 1,
  "text-opacity": 1,
  "icon-opacity": 1,
  "text-size": 16,
  "background-opacity": 1
}

const build = <Id extends string>(
  id: Id,
  type: LayerType,
  source: Source<string, any> | undefined,
  props: Common<string> & Record<string, unknown>
): Layer<Id> => {
  const paint: Record<string, Node> = {}
  const layout: Record<string, Node> = {}
  const table = properties[type]
  for (const [name, value] of Object.entries(props)) {
    const entry = table[name]
    if (!entry || value === undefined) continue
    const [section, key] = entry
    ;(section === "paint" ? paint : layout)[key] = Expr.toNode(value as Value<unknown, Dep>)
  }
  return {
    _tag: "Layer",
    id,
    type,
    source,
    paint,
    layout,
    filter: props.filter === undefined ? undefined : Expr.toNode(props.filter),
    visibleWhen: props.visibleWhen === undefined ? undefined : Expr.toNode(props.visibleWhen),
    minzoom: props.minzoom,
    maxzoom: props.maxzoom
  }
}

type Builder<S extends string, Pr, Props> = (feature: Fields<S, Pr>) => Props
const resolve = <S extends string, Pr, Props>(source: Source<S, Pr>, b: Builder<S, Pr, Props>): Props =>
  typeof b === "function" ? (b as (f: Fields<S, Pr>) => Props)(source.fields) : b

export const circle = <const Id extends string, S extends string, Pr>(
  id: Id,
  source: Source<S, Pr>,
  props: NoInfer<Builder<S, Pr, CircleProps<S>>>
): Layer<Id> => build(id, "circle", source, resolve(source, props) as any)

export const line = <const Id extends string, S extends string, Pr>(
  id: Id,
  source: Source<S, Pr>,
  props: NoInfer<Builder<S, Pr, LineProps<S>>>
): Layer<Id> => build(id, "line", source, resolve(source, props) as any)

export const fill = <const Id extends string, S extends string, Pr>(
  id: Id,
  source: Source<S, Pr>,
  props: NoInfer<Builder<S, Pr, FillProps<S>>>
): Layer<Id> => build(id, "fill", source, resolve(source, props) as any)

export const symbol = <const Id extends string, S extends string, Pr>(
  id: Id,
  source: Source<S, Pr>,
  props: NoInfer<Builder<S, Pr, SymbolProps<S>>>
): Layer<Id> => build(id, "symbol", source, resolve(source, props) as any)

export const background = <const Id extends string>(id: Id, props: BackgroundProps): Layer<Id> =>
  build(id, "background", undefined, props as any)

/** The readable name for a MapLibre property, for error messages and reports. */
export const readableName = (type: LayerType, key: string): string =>
  Object.entries(properties[type]).find(([, [, k]]) => k === key)?.[0] ?? key
