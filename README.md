# stagemap: typed, staged map styles on Effect (POC)

A proof of concept for writing MapLibre styles as **typed values with an algebra**
instead of JSON. The style is a tree of Effect-friendly data; a compiler decides
where each piece runs (compile time, GPU, tile worker, host) and emits ordinary
MapLibre style JSON.

```
packages/style   @stagemap/style: the library (Expr, Source, Layer, Style, Theme, Compile, Evaluate, Runtime)
apps/demo        Vite site: side-by-side comparison, composition, type safety, benchmarks
```

## Run it

```sh
direnv allow          # or: nix develop
pnpm install
pnpm dev              # demo at http://localhost:5173
pnpm check            # tsc for library, type-level tests and demo
pnpm test             # vitest (compiler, algebra, parity with MapLibre's evaluator)
pnpm bench            # Node benchmarks → apps/demo/src/generated/bench-node.json
pnpm bench:browser    # headless Chromium (SwiftShader) → bench-browser.json
pnpm smoke            # drives the Compare page in headless Chromium
pnpm --filter demo gen:type-errors   # re-captures the tsc messages shown on "Type safety"
```

The dev shell pins nixpkgs to the system revision and provides Node 24, pnpm and
Chromium (for the browser scripts). The demo has no basemap and generates its
data, so it works offline. The only external fetch is label glyphs from
`demotiles.maplibre.org`, and only at zoom ≥ 14.

## What it shows

```ts
const radius = Expr.mul(byZoom(1.5, 6), Expr.add(0.5, Expr.clamp(load, 0, 1.5)))

Layer.circle("stop-dots", stops, (stop) => ({
  radius,                                            // zoom curve inside arithmetic: hoisted for MapLibre
  color: Expr.match(Expr.status(stops, StopStatus), {   // exhaustive over a Status
    Idle: Expr.when(Expr.gt(load, 1), Expr.theme("warning"), modeColor(stop.mode)),
    Hovered: Expr.theme("accent"),
    Selected: Expr.theme("accent")
  }),
  visibleWhen: onSelectedRoute(stop.route)           // reads app state; compiler picks paint or filter
}))
```

- **`Expr<A, D>`**: `A` is the result type. `D` is what the expression reads:
  `never` (static), `"zoom"`, `"feature:<source>"`, `"status:<source>"`, or
  `"state"`. Layer properties restrict `D`. Layout properties and filters reject
  state and status, and a field of another source is a type error. Real `tsc`
  output is on the Type safety page.
- **Sources typed by Effect Schema**: `stop.riders` is `Expr<number, "feature:stops">`.
  The same Schema validates data, decodes clicked features, and types `match`
  over literal unions.
- **Host tier**: `Source.derive(stops, "load", s => s.riders / s.capacity)` is any
  TypeScript. It runs once per feature in `setData`, and the GPU reads the result
  as a field.
- **Styles are values**: `concat`/`empty` (a monoid), `insertBefore` with
  type-checked anchors, `remove`, `group` (opacity, visibility and minzoom pushed
  down into each layer), traversals like `mapProperty("line", "width", Expr.scale(1.5))`,
  and `fromJSON` for basemaps you don't own.
- **Theme as an Effect service**: `Compile.compile(style)` needs a `Theme` in its
  context. Dark mode or a partner brand is a different `provideService`, not a
  forked style file. Colour maths (`darken`, `alpha`) folds at compile time and
  only accepts static colours.
- **Several interpreters over one tree**: the MapLibre compiler; `Evaluate` (pure
  JS, property-tested against MapLibre's own evaluator); `Runtime.isVisible` for
  hit-testing; and a compiler report giving the cost of each state key, compiler
  rewrites, and the fields each source actually needs.

- **Validation levels for data coming in**: `Runtime.load(live, source, unknown)`
  checks at the level an Effect `Validation` service provides (`Full` by
  default, `Sampled`, `HashMatch`, `Trusted`) and fails with a typed `DataError`.
  `setDataUnchecked` is the path for rows your own code built, where the type is
  the proof. `Source.envelope` stamps a payload with `Source.schemaHash`, so a
  client can skip checking a producer built against the same Schema; a
  mismatch falls back to checking everything. See the Validation tab.

## What the benchmarks found

These are headless Chromium runs with software WebGL, measuring time to `idle`.
Treat the pairs as comparable; the absolute numbers are pessimistic.

- **Selecting a stop** is about 3× faster than the usual highlight-layer
  `setFilter` pattern: `Status` compiles to feature-state, so nothing is re-tiled.
- **Route filter: the cheapest form depends on the data size, so it's a compile
  option.** `visibleWhen` on state can lower to an opacity switch (`paint`: no
  re-tile, but every feature stays drawn and its paint values are re-evaluated
  on the main thread) or to a `global-state` filter (`filter`: one
  `setGlobalStateProperty` that re-tiles in workers). At 50k stops, `paint` is
  about 3× slower than hand-written `setFilter`, and `filter` is about 2× faster.
  The style source doesn't change; `Compile.compile(style, { visibleWhen })`
  picks the form.
- **Checking data costs about 0.2 µs per record** (Node, 6 fields): 10 ms for
  50k vehicles, a tenth of a 10 Hz tick. `Schema.is` is no cheaper than
  `decodeUnknownSync`, so the levels save time by checking fewer records: 1% of
  50k is 0.1 ms, and a matching schema hash costs about 1 µs.
- **Compile cost**: about 0.05 ms for the demo style and about 1 ms for 120
  layers. It runs once per style change, never per frame.
- Two MapLibre footguns surfaced while building this, and the library now
  handles both. The label fade (`fadeDuration`, 300 ms) delays `idle` after any
  symbol paint change. `setStyle(…, {diff: true})` wipes loaded GeoJSON unless
  the sources are carried over with `transformStyle`; `Runtime.restyle` does this
  for you.

## Limits of the POC

- GeoJSON sources only; derived fields over vector tiles would need a custom
  protocol or worker source.
- About 20 expression operators. Colour interpolation in `Evaluate` uses the
  nearest stop. Zoom curves can only combine when their stops match.
- A paint-only `visibleWhen` hides features but keeps them in the tiles: labels
  still take collision space, and hit-testing goes through `Runtime.isVisible`.
- No effect-ui integration yet. `Runtime` is the seam where a `Mount` would sit.
