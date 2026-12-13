# effect-cartography: typed, staged map styles on Effect (POC)

**Live demo: https://hzmmohamed.github.io/effect-cartography/** (a static build:
options that need the dev server, such as the HTTP tile server and server
picking, are hidden there; run `pnpm dev` for everything). The packages still
use the working name `@stagemap/*`.


A proof of concept for writing MapLibre styles as **typed values with an algebra**
instead of JSON. The style is a tree of Effect-friendly data; a compiler decides
where each piece runs (compile time, GPU, tile worker, host) and emits ordinary
MapLibre style JSON.

```
packages/style   @stagemap/style: the library (Expr, Source, Layer, Style, Theme, Compile, Evaluate, Runtime, Split, Derivation,
                 Tape, Budget, ZoomError)
packages/tiles   @stagemap/tiles: TileService (main thread / Web Worker / HTTP), tiler, clusters, MapLibre bridge,
                 backends (PMTiles, TileJSON/XYZ, FlatGeobuf; COGP in @stagemap/tiles/cogp) with cache, retry,
                 fallback, de-duplication
packages/maplibre-native  @stagemap/maplibre-native: Runtime.MapLike over maplibre-react-native 11 (types only, not run)
packages/pick    @stagemap/pick: PickService ("what is under the pointer"): MapLibre, pick tiles in a worker, server index
apps/demo        Vite site: side-by-side comparison, composition, type safety, benchmarks
experiments      research spikes and the per-interaction profiler (see docs/ideas.md)
                 experiments/pocketjs: the demo style on PocketJS's core (see docs/pocketjs.md)
                 experiments/typegpu: the stop layer through TypeGPU, on WebGPU and WebGL2 (see docs/typegpu.md)
```

## Run it

```sh
direnv allow          # or: nix develop
pnpm install
pnpm dev              # demo at http://localhost:5173
pnpm check            # tsc for library, type-level tests and demo
pnpm test             # vitest (compiler, algebra, parity with MapLibre's evaluator, tapes, budgets, demo golden logs)
pnpm bench            # Node benchmarks → apps/demo/src/generated/bench-node.json
pnpm bench:browser    # headless Chromium (SwiftShader) → bench-browser.json
pnpm smoke            # drives the Compare, Split, Targets, Backends, Pick and Tapes pages in headless Chromium
pnpm --filter demo test -u   # accept changed golden logs (apps/demo/test/golden/), after reading the diff
pnpm bench:tiles      # tile maker per tier (Node) → apps/demo/src/generated/bench-tiles.json
pnpm bench:split      # Split page placements × tiers (headless Chromium, ≤ 5 min) → bench-split.json
pnpm bench:backends   # Backends page: each backend cold vs warm cache (headless Chromium) → bench-backends.json
pnpm bench:gpu        # GPU tab through its remote runner (headless Chromium, ≤ 5 min): maplibre, gpu-baseline (load only), gpu → bench-gpu.json; --quick: 5k, all modes
pnpm --filter demo serve:gpu-remote   # serve the GPU runner to another machine (port 5174) → bench-gpu-remote.json
node apps/demo/scripts/profile-gpu-load.ts --n 200000 --zoom 14   # CDP trace of the GPU tab's load (and the z14 hand-off): what each long task ran
pnpm --filter demo gen:backends   # bake public/backends/ (also run by Vite on start when stale)
pnpm --filter demo gen:cogp       # COGP files in public/backends/ (downloads the cogp CLI once; docs/cogp.md)
pnpm --filter demo gen:tilejson   # TileJSON → typed Sources: src/backends/generated/remote-sources.ts
pnpm bench:pick-tiles # pick tile bytes and make time (Node) → bench-pick-tiles.json
pnpm bench:pick       # Pick page: main-thread cost, latency, agreement (headless Chromium, ≤ 5 min) → bench-pick.json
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

## Split: style work where the tiles are made

`Split.split(style, { placement: "server" })` cuts every property at the dependency
boundary. Subtrees that read only feature fields and named derivations go into a
JSON `Plan` that the tile maker evaluates per feature and stores as
`__p_<layer>_<property>`. Zoom, `state` and `status` stay in the client style, which
reads the baked fields instead:

```
radius = interpolate(zoom, 10→1.5, 16→6) × (0.5 + clamp(riders / capacity, 0, 1.5))
         └─────────── client ──────────┘   └──── baked: __p_stop-dots_circle-radius ────┘
```

- **The theme stays on the client.** A baked theme token is stored as its name
  (`"@warning"`). The client maps names to colours with a `match` that the compiler
  folds per palette. Colour maths on a token (`darken(accent, 0.35)`) becomes one
  name too and is folded on the client. A token used as a value (compared,
  interpolated) keeps its subtree on the client. A theme switch recompiles the
  client style and refetches no tiles.
- **Named derivations.** `Derivation.named(stops, "load", { input, output, fn })`
  registers a Schema-typed function as `"stops.load"`. Every process that imports the
  defining module resolves it by name, and its input is decoded and its output
  checked there. `Source.derive` closures still work locally; a server plan rejects
  them with a pointer to the fix.
- **`@stagemap/tiles`.** `TileService.getTile({ dataset, source, z, x, y, tier })`
  returns Mapbox Vector Tiles. Three Layers provide it: `local`, `Worker.layer`
  (interruption posts `Cancel`, and the worker drops queued requests) and
  `Http.layer` (`fetch` with the Effect's AbortSignal, served by `Server.handler`,
  which the demo mounts as Vite middleware under `/tiles`). `Protocol.register`
  bridges it to `maplibregl.addProtocol`: when MapLibre aborts a tile, the Effect is
  interrupted. There are three tiers:
  - `raw`: fields as given; the bridge derives on the main thread.
  - `derived`: named derivations plus supercluster clusters with typed aggregates.
  - `prestyled`: the plan baked in, with fields the client no longer reads dropped.

**What the numbers say** (Split page, headless Chromium + Node):

- **Clustering at the tile maker is the big win.** At z12, tiles shrink from 31 KB
  to 0.8 KB and load time drops by about 40%.
- **Pre-styling mostly saves bytes.** Tiles are about 40% smaller than derived ones
  at z14, and time to idle improves by only 10–15% at 50k stops (within a frame at
  10k).
- **Pre-styling's costs.** The client style grows slightly (2.9 KB vs 2.7 KB of
  name→colour tables), and the client still evaluates 60 of 73 per-feature
  operators.
- **Placement (main thread / worker / dev server) moves time to idle by about one
  frame.** MapLibre's parsing dominates. Raw low-zoom tiles are where the main
  thread would stutter: 8 ms to cut plus 20 ms to derive per tile at 50k.
- **Against the GeoJSON baseline, first load is 2–3× faster** (not counting the
  one-off index build, up to 80 ms at 50k). Theme switches take about 33 ms instead
  of 83–100 ms.

## Targets: one style, several renderers

`Compile.compile(style, { target })` lowers what a renderer lacks; the same
`setState` / `setStatus` calls then produce the map calls that renderer
understands (Targets tab; `Recorder` logs them).

| | GL JS 6 | Native ≥ android 13.4 / iOS 6.30 | older native |
|---|---|---|---|
| `Expr.state` | `global-state` · 1 call | folded literals · 1 `setPaintProperty`/`setFilter` per property that reads the key | same |
| `Status` | `feature-state` | `feature-state` | base + overlay layers split by id filters · ≤ 3 `setFilter` |
| id | `promoteId` | top-level feature `id` | same |

A randomized test checks that MapLibre's own evaluator shows the same values
for every feature on every target after the same updates. The native adapter
(`@stagemap/maplibre-native`) typechecks against maplibre-react-native 11.5.1
and has never run on a device; its README has the command mapping, the gaps
and a design note for an effect-ui Fabric backend.

## Tapes and budgets

Two ideas from the PocketJS exploration (`docs/pocketjs.md`), made part of the
library. The Tapes tab shows both.

**`Tape`: a session that replays to the same map calls.** Time is a frame
counter. `Tape.record(live, …)` gives a session with `Live`'s mutators; each
one queues an event (`setState`, `setStatus`, data by reference and content
hash, `restyle` by reference and compiled-style hash, camera, pointer), and
`tick()` applies the queue at the next frame start, in order. Replay runs the
same `apply`, so it is the recording.

- The wire form is one tuple per event: the demo's four-second session is
  about 1 KB (`Tape.encode`, a Schema codec that rejects unsorted or
  out-of-range frames).
- `Tape.golden(tape, library)` replays on a fresh `Recorder` and logs the map
  calls per frame. `apps/demo/test/golden/demo-session.{web,native,legacy}.txt`
  are those logs for the demo session: which MapLibre calls it makes on each
  renderer, as a snapshot.
- Tests: the live log equals the replay byte for byte, also with delays,
  allocation churn and forced GC between frames; a fork diverges at the frame
  it was cut (`Tape.fork`, `Tape.firstDivergence`); `Tape.seek` brings a live
  map back to any frame, which is how the scrubber works.
- A replay elsewhere needs a `Tape.library` with the same names. Styles resolve
  per target, so a tape recorded on the web replays on native; a style or data
  that changed since recording is refused (its hash differs).

**`Budget`: what a device allows, in the cost report.**
`Compile.compile(style, { budget, hints })` adds `report.budget`: per layer and
in total, nodes, draw calls, memory, bytes per tile, ops per interaction, ms
per state change and zoom error, each limit labelled pass or over with the
reason. `hints` gives data sizes (feature counts per source, a sample feature,
extents).

- Presets: `Budget.ax333.{standard,hard,extreme}` are PocketJS's AX333 gates
  for a real PSP (ops per idle frame / per active frame / live nodes, 8 MB);
  `Budget.handheld` adds a 25% zoom error limit; `Budget.web` is the RAIL
  100 ms response and tippecanoe's 500 KB tile ceiling.
- Every estimate is a formula in `Budget.formulas`, with the measurements it
  was fitted on or checked against: `apps/demo/test/budget.test.ts` re-checks
  them against `src/generated/bench-tiles.json` and PocketJS toy 1 (all within
  3%, or exact). Draw calls are not checked: nothing here measures them.
- `ZoomError.compute(style, { levels, step, mode })`: on a renderer that draws
  discrete levels and scales between them, the demo's sizes are up to 75–78%
  off just before the next level (62% at z12.95, the toy's sample);
  half-levels bring that to about a third.

What the demo style gets: at 50,000 stops a route filter is about 325 ms of
worker time, over the web budget (it fits at 2,000); on the handheld budget
600 stops are 2,186 nodes against 145, and a level change is 12,930
operations.

## Backends: any tiling system behind the TileService

`@stagemap/tiles` backends put other storages behind the same `TileService`.
Each one states its **storage**, its **encoding** (MVT, PNG, …) and the **tiers it
can make**, in its type:

| backend | storage | tiers | how |
|---|---|---|---|
| `Backend.tiler`, `Backend.tileServer` | in memory / HTTP | all | the existing `Tiler`, here or behind `/tiles` |
| `PMTiles.make` | one static file | the tier it was baked with | HTTP range requests (browser, worker, Node) |
| `Xyz.make` | someone else's server | `raw` | TileJSON, then `{z}/{x}/{y}` |
| `FlatGeobuf.make` | one static file of features | all | range-read the spatial index for the tile's bbox, then cut with `Tiler` |

```ts
const tiles = pmtiles.pipe(withRetry(), withFallback(live), withDedup, withCache)
Backend.getTile(xyz, { ...at, tier: "prestyled" })   // type error: a remote server only has raw tiles
```

- **Capabilities are types.** `TileBackend<Tiers, Encoding, R>`: tiers are
  contravariant (a backend that makes every tier stands in for a raw-only one,
  never the reverse); `withFallback` unions them; a PNG archive can't fall back to
  MVT or be provided as the vector `TileService`. Through the untyped service an
  unsupported tier fails with a typed `TierUnsupported`. Tests are in
  `packages/tiles/type-tests/backends.ts`.
- **Pre-styled tiles with no tile server.** `pnpm --filter demo gen:backends` (and
  Vite on start, when stale) bakes the demo style's Split plan into PMTiles archives
  under `apps/demo/public/backends/` (z0–14; 230 KB for 10k stops, 830 KB for 50k),
  stamped with the plan's hash. The theme isn't in the plan, so a theme switch
  refetches nothing; change the feature-only part of the style and the archive is
  refused, and the fallback serves until it's baked again.
- **Typed remote sources.** TileJSON `vector_layers` field types become an Effect
  Schema and a `Source` at run time (`Xyz.sources`), and a `.ts` file for `tsc`
  (`Xyz.codegen`, `gen:tilejson`). Fields described in prose become `Schema.Unknown`.
- **Combinators for any backend** (`Compose`): `withCache` (a `TileCache` service:
  memory in Node, the Cache API in browsers; the key is the backend's content
  version plus dataset, tileset, tier and z/x/y, so theme and app state can't reach
  it), `withRetry` (exponential backoff on retryable failures only), `withFallback`
  (says why each backend was skipped), `withDedup` (shares in-flight tiles; cancels
  only when every waiter has gone), plus `withOutage` and `observe`.
- **Writers.** `PMTiles.write` (spec v3, leaf directories when needed, gzip) and
  `FlatGeobuf.write` (Hilbert-sorted packed R-tree: the `flatgeobuf` package's own
  serializer writes no index, which bbox reads need).

**What the numbers say** (Backends page, headless Chromium, loopback, one run per row):

- **PMTiles matches the live server** within a frame or two (cold 117–148 ms vs
  98–184 ms). At 50k z14 it sends 201 KB vs 485 KB, but only because its tiles are
  gzipped and the live server's aren't. Fixed cost: four extra requests per load
  (16 KB header reads and metadata).
- **A warm cache removes the network, not the drawing**: 0 bytes and 102–163 ms to
  idle for every backend with ready-to-draw tiles, at most two frames better than cold
  on loopback.
- **FlatGeobuf is the expensive one cold**: 0.9 MB at 10k z14, 2.8 MB at 50k z14,
  11 MB and about 1 s at 50k z12 (clustered tiles read a 25% margin; a point is
  ~200 bytes; tiles don't share reads). The index reads are cheap.
- **Raw XYZ tiles are big and the cache doesn't make them fast**: 2.6 MB at 50k z12,
  and 328 ms warm, because raw tiles are derived on the main thread after the cache.

**COGP** (Cloud-Optimized GeoParquet, `@stagemap/tiles/cogp`) is a sixth backend,
spiked in `docs/cogp.md`. The style decides what each tile reads: columns per
zoom, filters lowered to Parquet statistics, the level of detail, and baked
columns per style version.

- Cold, it sends 1.1–5.4× fewer bytes than FlatGeobuf, but 6–60× more than
  PMTiles.
- Projection saves 72% on a wide file.
- Filter pushdown skips nothing on COGP's spatially sorted layout.
- Thinned levels undercount clusters 12×, so thinning is opt-in per layer.

## Pick: what is under the pointer

`PickService.pick({ point, zoom, layers })` returns the topmost visible feature,
`Option<{ layer, source, id, properties }>`, and `PickService.hover` adds
latest-move-wins hovering on top. Three Layers provide it:

- `Maplibre.layer`: `queryRenderedFeatures` on the main thread, filtered by
  `Runtime.isVisible`. Nothing leaves the device.
- `Worker.layer`: pick tiles looked up in a Web Worker. The page posts the
  pointer and gets an id back. The tiles are made in the worker from the
  `TileService` (nothing leaves the device), or fetched from the server (tile
  requests only).
- `Server.layer`: a `flatbush` index per tile on the server, for clicks on data
  too big to ship. Every pointer position goes over the network.

**Pick tiles** are id rasters made from the vector tiles the map draws:

- **Resolution and zoom.** One pixel per screen pixel, at quarter zoom levels.
  Positions are exact to about half a pixel, and the radius and width are
  evaluated up to ⅛ zoom away (±9%).
- **Overlaps.** Each pixel keeps the topmost feature of each visibility class:
  same layer, same values of the fields its state-dependent `visibleWhen`
  reads. A route filter therefore reveals the stop beneath, and never misses one.
- **Encoding.** A trie palette, run-length pixels with copy-the-row-above runs,
  then gzip.
- **Cache key.** `pick/<spec hash>/<tier>/<dataset>/<z>/<x>/<y>@<level>`. State
  is evaluated at lookup, so a tile is the same for every user and the server
  sends it `immutable`.

**What the numbers say** (Pick page):

- `queryRenderedFeatures` costs 0.3–0.7 ms per move, with a worst case of
  6–7 ms. The worker costs about 0.04 ms per move, and its worst case is 0.3 ms.
- Pick tiles weigh about as much as gzipped vector tiles (40 KB at 50k stops,
  120 KB at 500k, at z14).
- Pick tiles disagree with MapLibre at 9–12% of hit points, nearly all within a
  pixel of a circle's edge.
- The server index is within 0.5–2% of MapLibre but needs 2–3 ms per pick even
  over loopback.

## GPU: data layers as shaders, inside MapLibre

`Compile.compile(style, { target: Target.gpu() })` compiles circle and line
layers to WebGL2 programs drawn as MapLibre custom layers, at their place in the
layer order; MapLibre keeps the background, labels, camera and gestures. Each
subtree is bound at the rate its dependency tier changes:

| tier | bound as | a change costs |
|---|---|---|
| static | constant in the shader | a program rebuild |
| theme token, static colour maths | one vec4 uniform per distinct expression | one uniform |
| `feature:<src>` | vertex attribute, evaluated once per feature on the CPU (a compiled closure) | one upload |
| feature tier picking between themed colours | an index attribute and a table of theme uniforms | as its parts |
| `zoom` | one uniform | nothing |
| `state` | one uniform per key | one uniform |
| `status:<src>` | one texel per feature (RGBA8UI, up to 4 statuses) | one texel |

- **Unsupported means MapLibre, decided at compile time.** Symbols, fills,
  backgrounds, imported JSON, a `concat` that reads state, a miter join or a
  dasharray stay ordinary MapLibre layers, and `report.gpu` says why per layer.
  `Target.gpu({ strict: true })` makes that a `CompileError` for circle and
  line layers. String building on feature data alone is fine: it runs once
  per feature on the CPU.
- **Same runtime calls.** `setState` → uniforms, `setStatus` → a texel,
  `setDataUnchecked`/`load` → one column build and upload (MapLibre only gets
  the fields its own layers read), `restyle` → uniforms, a program rebuild only
  when the shader text changes, a re-upload only when the attributes change.
- **Load path.** MapLibre gets a source's data only when one of *its* layers
  can draw it: `compiled.gpu.maplibreZoom` is each MapLibre source's zoom
  range, and below it the data stays on the host (the demo's stops reach
  MapLibre at z14, for the labels; a load at z12 never serialises them).
  `Runtime.attach(map, compiled, { columns: Gpu.Worker.client(worker) })`
  builds the columns in a Web Worker: features are packed to typed arrays in
  ~8 ms slices, the worker runs the same column build, and the arrays come
  back transferred. Named derivations (`Derivation.named`) cross by name; a
  `Source.derive` closure keeps that layer on the main thread, and
  `live.gpu.stats.uploads` says why. At 200k stops (headless): 1,226 → 271 ms
  to idle, longest main-thread task 703 → under 50 ms. The cost moves to the
  first zoom into the labels' range: one ~420 ms hand-off task there.
- **Picking:** `@stagemap/pick`'s `Gpu.layer` is a `PickService` over the
  uploaded columns (a flatbush index, then the layer's own shader logic in JS
  for the radius and `visibleWhen`).
- **Instancing** is `"auto"` by default: instanced on hardware, four vertices per
  feature on software renderers (SwiftShader runs instances one at a time).
  Attribute 0 is always per vertex (ANGLE on Mesa draws nothing otherwise).
- **Checked three ways:** a JS mirror of the shader IR against `Evaluate` over
  random expressions, features, zooms, states, statuses and themes (unit tests);
  the generated GLSL run with transform feedback against `Evaluate` (smoke); the
  picture against MapLibre's (smoke: 0.19% of drawn pixels differ by > 32/255).
- **Limits:** mercator only (skipped on the globe), no pitch-scaled circles,
  round joins only, translucent lines darken where their segments overlap,
  float32 positions relative to an origin (fine to about z18), no fill layers,
  no tiling (every feature is drawn every frame), a lost WebGL context is not
  restored.

## Where the time goes, and what could change it

`docs/ideas.md` profiles every interaction inside MapLibre and tests four ideas
with spikes in `experiments/`. In short (headless Chromium, software WebGL,
50k stops):

- A steady frame costs the main thread 0.6–0.7 ms. Labels are its only
  per-frame problem (up to 24 ms a frame at z14.5).
- A state or theme change is paid in MapLibre's worker: 325 ms per change, 63%
  of it the expression interpreter. The main thread stays under 8 ms, except
  for theme switches, where `setStyle` clones the inline GeoJSON (61–71 ms).
- Compiling a layer to a shader, with each dependency tier bound at the rate it
  changes, takes load from 900 ms to 26 ms and a route filter from 333 ms to one
  frame (`experiments/gpu-tiers`).
- Label placement precomputed per zoom cuts main-thread label time by 95%, at
  the cost of fewer labels between integer zooms (`experiments/labels`).
- The label numbers above this section were taken with `fadeDuration: 0`, which
  makes MapLibre place every label again on every frame.

## A handheld as a target

`docs/pocketjs.md` asks what [PocketJS](https://github.com/pocket-nexus/pocketjs)
(a Rust UI core for the PSP and other small devices, also built to WebAssembly)
offers stagemap, with toys in `experiments/pocketjs/` that run the demo style
on PocketJS's own core. In short:

- Static, feature, status and state tiers have a home in PocketJS's baked style
  table and node tree. Zoom does not: sizes are up to 62% off between levels.
- A six-second map session is a 158-byte tape of button masks. It replays to
  the same 360 frames in Node and in Chromium, and a fork diverges at the frame
  it was cut.
- One node per feature is over a handheld's budget at 600 stops. The same map
  cooked into indexed tiles takes 11 nodes and 0.9 MB for z10–15, and a theme
  switch or route filter is a 1 KB palette.

## TypeGPU as a way to write the shaders

`docs/typegpu.md` asks what [TypeGPU](https://docs.swmansion.com/TypeGPU/)
offers the shader target, with a spike in `experiments/typegpu/`. In short
(software rendering; real-GPU numbers pending):

- An Effect Schema maps to a TypeGPU struct with field names checked by `tsc`,
  and the layer's expressions compile to one typed tree that TypeGPU prints as
  WGSL and as GLSL. Both draw the same picture as the hand-written shader.
- `@typegpu/gl`'s WebGL root cannot draw the layer, but its GLSL generator
  alone puts TypeGPU-written shaders inside a MapLibre custom layer.
- The same generated function runs as a compute pass and agrees with
  `Evaluate` on every feature. It costs 78–112 KB gzip against 4.5 KB, through
  a seam that is not a public API, so the hand-written target stays the plan.

## Limits of the POC

- `Compile` emits GeoJSON sources; tiles come from `@stagemap/tiles` via a custom
  protocol (`Vector.vectorize`). The HTTP placement needs the dev server
  (`vite build` output has no `/tiles`).
- The plan travels by importing the same style module on both sides. It is plain
  JSON and could be shipped instead, but nothing does that yet.
- About 20 expression operators. Colour interpolation in `Evaluate` uses the
  nearest stop. Zoom curves can only combine when their stops match.
- A paint-only `visibleWhen` hides features but keeps them in the tiles: labels
  still take collision space, and hit-testing goes through `Runtime.isVisible`.
- Backends: the PMTiles writer doesn't de-duplicate identical tiles; FlatGeobuf
  range requests already sent aren't aborted on interruption (the reader shares
  one HTTP client per file), and its merge-gap setting is process-wide; the
  `public/backends/` files are generated, not committed (13 MB).
- Pick tiles read a neighbour tile only when their own features reach past the
  tile buffer. A wide feature next to a tile with only small features is missed
  there. Status in a `visibleWhen` is seen at its initial value by the worker
  and the server.
- No effect-ui integration yet. `Runtime` is the seam where a `Mount` would sit.
