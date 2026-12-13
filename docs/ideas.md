# Where the time goes, and what could change it

Research notes on the stagemap proof of concept: a profile of every interaction
inside MapLibre, a ranked list of ideas, and four small spikes that test the
most promising ones with numbers.

Each claim below is marked **measured** (a run in this repository, reproducible
with the command given) or **speculation** (reasoning that no run here backs).

## How to read the numbers

- Everything ran in headless Chromium 158 with **SwiftShader, a software WebGL
  renderer**. JavaScript time on the main thread and in workers is real. Frame
  pacing and the GPU process's time are not what a hardware GPU gives: frames
  are quantised to 16.7 ms, and rasterising 50,000 circles alone takes
  SwiftShader about 19 ms a frame.
- **WebGPU is not available here** (`requestAdapter()` returns `null` under
  every flag set tried, `experiments/lib/probe-gpu.ts`), so no WebGPU idea was
  tested. OffscreenCanvas with WebGL2 works.
- The data is the demo's synthetic Cairo network: 50,000 stops unless stated,
  12 routes, MapLibre GL JS 6.21, a 1200 × 800 map.
- Each figure is one run. Repeated runs agreed to within a frame or two for
  times to idle and within about 10% for thread times.

## Part 1: the profile

`experiments/profile/run.ts` takes one Chrome trace per interaction (the
`Tracing` domain through playwright-core) and attributes the V8 CPU samples of
every thread to named phases of MapLibre. Phase names need MapLibre's unminified
build (`STAGEMAP_MAPLIBRE_DEV=1`); the production build gave the same totals
within noise. Raw results are in `experiments/profile/results/`.

All rows below are **measured**: 50,000 stops, the demo's staged transit style,
`visibleWhen` lowered to paint, label fade at MapLibre's default of 300 ms.

| interaction | to idle / per frame | main thread busy | longest main task | worker busy | where it goes |
|---|---|---|---|---|---|
| Load 50k stops | 874 ms | 160 ms | **106 ms** | 793 ms | see below |
| Redraw, nothing changing (90 frames) | 0.6 ms JS a frame | 100 ms | 4.7 ms | 0 | draw calls |
| Pan at z12, no labels (120 frames) | 0.7 ms JS a frame, max 1.2 | 179 ms | 5 ms | 12 ms | draw calls, camera, tile cover |
| Pan at z14.5, labels (120 frames) | 0.8 ms median, **p95 11, max 24** | 551 ms | 35 ms | 503 ms | labels: 40% of main-thread samples |
| Zoom 11 → 15 (120 frames) | 0.7 ms median, p95 4.3, max 19 | 419 ms | 22 ms | **1,279 ms** | worker: expressions 32%, PBF encode 29% |
| Route filter (6 changes) | 366 ms each | 194 ms | 7.6 ms | **1,981 ms** | worker: expressions 63%, paint arrays 14% |
| Theme switch (6 changes) | 404 ms each | 589 ms | **71 ms, six over 50 ms** | **2,009 ms** | worker as above; main: style clone and compare |
| Select a stop (20 changes) | 19.5 ms each | 74 ms | 38 ms (first only) | 0 | one frame |
| Hover (240 pointer moves) | 0.13 ms a move in hit-testing | 349 ms over 8 s | 4.9 ms | 0 | not a bottleneck |

### What the profile says

1. **A steady frame costs the main thread almost nothing.** With no labels in
   view, MapLibre spends 0.6–0.7 ms of JavaScript a frame at 50,000 stops and
   never runs a task longer than 5 ms. Moving the whole renderer off the main
   thread would win back about 1 ms a frame in this state.

2. **Labels are the main thread's only per-frame problem.** At z14.5, placement,
   collision and opacity updates are 240 ms of 602 ms sampled (40%; 53% of the
   JavaScript once native time is set aside), and they are what lifts a frame
   from 0.8 ms to 11 ms at p95 and 24 ms at worst.

3. **A state or theme change is paid in the worker, not on the main thread.**
   A route filter costs 325 ms of worker time per change: MapLibre rebuilds
   every tile's buckets, and 63% of that is its expression interpreter running
   once per feature per property, plus 14% writing the results into paint
   arrays. The main thread's longest task is 7.6 ms.
   *This corrects the earlier reading* ("a global-state change costs
   O(features) on the main thread"): at MapLibre 6.21 it is O(features) in the
   worker. The user still waits 350–400 ms for the picture, but the page stays
   responsive.

4. **Theme switches do block the main thread, and the cause is ours.**
   `Runtime.restyle` calls `setStyle` with a diff. MapLibre deep-clones the
   style and deep-compares the sources, and the GeoJSON data sits inline in the
   style: 348 ms of clone and compare across six switches, one 61–71 ms task
   each (251 ms each at 200,000 stops).

5. **Loading GeoJSON is 40% format conversion.** Of roughly 950 ms of thread
   time: serialising the features to the worker (96 ms, the main thread's 106 ms
   task), deserialising them (103 ms), encoding each tile to PBF (183 ms) and
   decoding it again (20 ms). MapLibre's expression interpreter is another
   151 ms.

6. **`fadeDuration: 0` distorts the repository's own label numbers.** MapLibre
   forces a full placement on every frame when the fade is 0
   (`forceFullPlacement ||= fadeDuration === 0`). The existing benchmarks set
   it to reach `idle` sooner. With it, panning at z14.5 costs 15.7 ms of
   JavaScript a frame at the median instead of 0.8 ms, and 2,679 ms of main
   thread instead of 551 ms. No production map should run with it.

7. **Feature-state is cheap until tiles are big.** Selecting a stop takes one
   frame at 50,000 stops. At 200,000 it costs the main thread 55 ms per change
   (19 of 20 tasks over 50 ms, up to 149 ms; measured in the gpu-tiers spike).
   The cause was not profiled; MapLibre rewriting and re-uploading the tile's
   whole paint buffer is the likely one (**speculation**).

8. **Hover and picking are not bottlenecks** at this size: 0.13 ms per move.
   Pick tiles solved a worst case, not a typical one, as the README already
   says.

Two tracing artefacts are filtered out and documented in
`experiments/lib/trace.ts`: the V8 profiler starting costs 35–60 ms on the main
thread and 200–300 ms in the worker, once per trace.

## Part 2: the ideas, ranked

Ranked by expected impact × feasibility × novelty. "Spiked" means a prototype
in `experiments/` measured it.

| # | idea | status | outcome |
|---|---|---|---|
| 1 | Dependency tiers as GPU binding rates: compile a layer to a shader | **spiked** | confirmed: 10–45× on load, filter, theme |
| 2 | Label placement decided ahead of time, per zoom | **spiked** | confirmed: main-thread label time −95%; density trade-off |
| 3 | Theme switch as a compiled property diff, not `setStyle` | **spiked** | confirmed: removes every long task; worker cost unchanged |
| 4 | Renderer in a worker on an OffscreenCanvas | **spiked** | confirmed for app jank; little to gain from MapLibre's own cost |
| 5 | Columnar data (Arrow/GeoArrow) from network to GPU | partly, inside 1 and 4 | 50k rows to GPU in 26 ms; hand-over to a worker 2.5–3.5 ms |
| 6 | Compile expressions to JavaScript for the tile maker | not spiked | speculation, sized by the profile |
| 7 | Differential updates from Effect streams to GPU buffers | not spiked | speculation; follows from 1 |
| 8 | Tile prefetch from camera velocity, with interruption | not spiked | speculation, sized by the profile |
| 9 | Replay and collaboration from a message log | not spiked | speculation; cheap after 1 |
| 10 | WebGPU compute for collision or picking | not testable here | low priority given 2 and the hover numbers |
| 11 | Binding-rate types beyond maps | not spiked | speculation |

### 1. Dependency tiers as GPU binding rates

**Mechanism.** `Expr<A, D>` already says what every sub-expression reads.
MapLibre ignores that: any data-driven paint property is evaluated per feature
in JavaScript and stored per vertex, so anything that changes it (state, theme)
rebuilds tiles. The spike compiles the layer to a shader instead and binds each
tier at the rate it changes:

| tier | bound as | a change costs |
|---|---|---|
| static | constant in the shader | recompile |
| zoom | one uniform | one uniform |
| `feature:<source>` | vertex attribute, uploaded once | one upload |
| `status:<source>` | one texel per feature | one texel |
| `state` | one uniform per key | one uniform |
| theme token | one uniform per token | one uniform |

Strings are dictionary-encoded into small integers shared by literals, fields,
state values and status tags. The demo's stop layer compiles to a 1.9 KB vertex
shader with three attributes (`load`, `mode`, `route`): 10 constants, 1 zoom
read, 4 attribute reads, 3 status reads, 2 state reads, 9 theme reads.
`experiments/gpu-tiers/Glsl.ts` is the compiler (240 lines);
`Renderer.ts` draws it in a MapLibre custom layer.

**Evidence (measured, `node gpu-tiers/run.ts`).** Same layer, same
interactions, time to idle:

| | MapLibre, 50k | shader, 50k | MapLibre, 200k | shader, 200k |
|---|---|---|---|---|
| Load | 900 ms | **26 ms** | 2,918 ms | **104 ms** |
| Route filter | 333 ms | **16.5 ms** | 1,193 ms | **26 ms** |
| Theme switch | 367 ms | **36 ms** | 1,350 ms | **102 ms** |
| Select a stop | 17.5 ms | 18 ms | 53 ms | 51 ms |
| Pan, frame gap | 16.7 ms | 16.7 ms | 50 ms | 50 ms |
| Worker time, 6 filters | 1,854 ms | **0** | 6,690 ms | **0** |
| Main thread, 20 selects | 68 ms | 20 ms | **1,109 ms** | **22 ms** |

- The shader's times are frames, not work: a filter is one uniform and the
  next frame. The main thread does 10 ms of work across six filter changes.
- The two renderers draw the same picture: 0.4% of the pixels MapLibre draws
  differ by more than 32/255, all on circle edges.
- Drawing every stop untiled costs the GPU process the same as MapLibre's tiles
  (1,561 ms against 1,525 ms for 90 frames at 50k).
- The headless runs draw four vertices per feature. With instancing SwiftShader
  takes 417 ms a frame against 16.7 ms: it runs an instanced draw one instance
  at a time. That is a software-renderer artefact, but nothing here shows how
  instancing behaves on real hardware.

**Risks.**
- It is a renderer. Circles took about 420 lines (compiler and renderer); lines need joins, caps and dashes
  in the vertex shader; fills need triangulation once at load; text needs
  shaping and SDF glyphs and should stay in MapLibre.
- Expressions that build strings (`concat`, `upcase`) have no shader form. The
  compiler must fall back to a MapLibre layer for them, and say so in the cost
  report.
- No tiling: every feature is drawn every frame. Fine for hundreds of thousands
  of points on hardware (**speculation**); millions need the repo's cluster
  tiles or per-tile columns.
- Picking must come from elsewhere. `@stagemap/pick` already provides it without
  MapLibre's feature index.
- Float precision: positions are stored relative to an origin, but the matrix
  is still float32. Past z18 it needs the usual relative-to-centre treatment.
- Real GPUs, mobile, and memory were not measured.

**To build it properly.** A `gpu` target in `Compile` for circle, then line and
fill layers, emitted as MapLibre custom layers so the basemap and labels stay
where they are. A property test that reads pixels (or uses transform feedback)
and compares the shader with `Evaluate`, as the existing parity test does for
MapLibre. A fallback per layer. Three to five weeks for circle, line and fill
with tests (**speculation**).

### 2. Label placement decided ahead of time

**Mechanism.** Each point gets `lz`, the lowest integer zoom at which its label
fits, from a greedy pass in priority order (`experiments/labels/Precompute.ts`,
80 lines). A label placed at zoom z stays placed above it, so one number
describes every zoom. The layer filters on `lz <= zoom` and tells MapLibre not
to collide (`text-allow-overlap`, `text-ignore-placement`). The result reads no
camera, user or state, so it can be baked into tiles and cached for everyone.

**Evidence (measured, `STAGEMAP_MAPLIBRE_DEV=1 node labels/run.ts`).**
120 frames at 50,000 stops:

| | MapLibre collides | precomputed |
|---|---|---|
| Pan: main-thread label time | 170 ms | **8 ms** |
| Pan: JS per frame, p95 / max | 8 / 17.4 ms | **1.1 / 1.8 ms** |
| Zoom 14 → 16.9: main-thread label time | 229 ms | **13 ms** |
| Zoom: JS per frame, p95 / max | 12 / 17.4 ms | **1.3 / 3 ms** |
| Pan with `fadeDuration: 0`: label time | 1,571 ms | 36 ms |
| Precompute, once, for 50,000 stops | n/a | 76 ms |

**What it costs.**
- **Fewer labels between integer zooms.** Placement is tested at the low end of
  each zoom range, where boxes are largest on the ground. On screen: 226 labels
  against 248 at z14, 129 against 258 at z14.5, 73 against 260 at z14.99, then a
  jump at z15. Part of the time saved is simply fewer labels in the tiles.
- Only right for a north-up, unpitched map.
- Labels of different layers no longer collide with each other.
- The box model is an estimate (6.3 px a character). Real glyph metrics are
  needed, and are available wherever tiles are made.

**To build it properly.** Quarter-zoom levels through a paint expression
(`text-opacity` as a step on zoom reads fractional zoom; **speculation**, not
tested) would smooth the density steps. Add it as a named derivation in the
tile maker, so it lands in `derived` and `prestyled` tiles. About a week.

### 3. Theme switch as a compiled property diff

**Mechanism.** The compiler produced both styles, so the changed paint
properties are a comparison of two small objects. Send those with
`setPaintProperty`; never hand MapLibre the sources.

**Evidence (measured, `gpu-tiers/run.ts`, mode `maplibre-diff`).**

| theme switch | `setStyle` + diff | property diff |
|---|---|---|
| Main thread, 6 switches, 50k | 488 ms, 6 tasks over 50 ms | **118 ms, longest 5.6 ms** |
| Main thread, 6 switches, 200k | 1,557 ms, longest 251 ms | **249 ms, longest 6.5 ms** |
| Time to idle, 50k | 367 ms | 317 ms |

The worker still rebuilds every tile (1.7 s for six switches). It fixes
responsiveness, not latency. **This is worth doing now:** a day's work in
`Runtime.restyle`, and it applies to `setWide` and `setVisibility` too.

**Update (implemented).** `Runtime.restyle` now diffs the two compiled specs
(`Runtime.propertyDiff`) and sends the changed properties one by one; it falls
back to `setStyle` only when a change can't be applied directly (a new source,
a new root `state` block). Re-measured with `gpu-tiers/run.ts --modes maplibre`,
which goes through `Runtime.restyle`: the longest main-thread task during six
theme switches is 4.5 ms at 50k and 6 ms at 200k (was 61–71 ms and 251 ms),
the same as the hand-written `maplibre-diff` mode. Time to idle is unchanged
(333 ms at 50k): the worker still rebuilds the tiles.

### 4. Renderer in a worker on an OffscreenCanvas

**Mechanism.** The shader renderer needs only a WebGL2 context and a matrix, so
it runs in a worker on a canvas handed over with `transferControlToOffscreen`.
Columns are transferred, not copied.

**Evidence (measured, `node offscreen/run.ts`).** Three seconds of animation,
50,000 stops, with the main thread blocked 120 ms out of every 200:

| renderer | page idle | page busy |
|---|---|---|
| Main thread | 179 frames, max gap 50 ms | **110 frames, 15 gaps of 100 ms** |
| Worker | 181 frames, max gap 16.8 ms | **181 frames, max gap 16.8 ms** |

Handing the canvas and columns to the worker took 2.5–3.5 ms.

**How to read it.** The profile says MapLibre takes about 1 ms a frame of the
main thread, so moving *MapLibre* to a worker would gain little, and it cannot
run there anyway (it needs the DOM). The gain is the other way round: the map
stops inheriting the application's jank. Pointer input still arrives on the
main thread, so a drag is as late as the page is busy; only animation the
worker drives itself (easing, inertia, live data) is protected. Placement would
be an Effect `Layer`, like `TileService`. It only exists if idea 1 grows into
the renderer for the layers that matter.

### 5. Columnar data from network to GPU

**Mechanism.** Ship features as typed columns (Arrow or GeoArrow record
batches) and upload them as they are.

**Evidence.** Measured indirectly: 40% of GeoJSON load is conversion between
formats (profile, point 5). In the gpu-tiers spike, 50,000 row objects become
columns and reach the GPU in 26 ms, against 900 ms through GeoJSON. Not
measured: an actual Arrow file read over HTTP, which would skip the row
objects too.

**Risks.** Only pays off with a renderer that takes columns (idea 1). With
MapLibre the gain stops at its tile pipeline, as the README's worker and server
placements already showed.

### 6. Compile expressions to JavaScript for the tile maker (speculation)

The interpreter is 63% of a tile rebuild and 19–32% of load and zoom. A
compiler from `Expr` to a JavaScript function per property would cut that, but
it can only run where stagemap makes the tiles (the `prestyled` tier), not
inside MapLibre's worker. Idea 1 removes the same cost for state and theme
without it. Worth a micro-benchmark before any commitment.

### 7. Differential updates from Effect streams to GPU buffers (speculation)

With idea 1, state is already O(1). What remains is data that changes per
feature, such as live vehicle positions: a stream of changed rows becomes
`bufferSubData` on the affected ranges of the affected columns. The dependency
types say which columns a field feeds. Not spiked. The comparison would be
`setData` on a GeoJSON source, which re-tiles everything.

### 8. Tile prefetch from camera velocity (speculation)

During a zoom the worker is busy 1,279 ms with tasks up to 216 ms, and that is
when tiles arrive late. Prefetching the next zoom level while the gesture is
under way would hide part of it, and `TileService` already interrupts
abandoned requests. It only helps tiles made by stagemap. Not spiked.

### 9. Replay and collaboration (speculation)

With idea 1 the whole visual state is a camera, a handful of uniforms and a
status texture. That is a small message log, which makes replay and shared
views cheap. It addresses no measured bottleneck.

### 10. WebGPU compute (not testable here)

**Update.** WebGPU is now testable here in software: `--enable-unsafe-webgpu`
gives headless Chromium a SwiftShader adapter (it cannot present to a canvas).
`docs/typegpu.md` runs the layer's style evaluation as a compute pass and
compares it with `Evaluate`.

Collision on the GPU competes with idea 2, which removes collision from the
client altogether. Picking costs 0.13 ms a move. Low priority until a profile
on real hardware says otherwise.

### 11. Binding-rate types beyond maps (speculation)

The general form of idea 1: type every derived value by what it reads, and let
a compiler bind it at the rate that input changes. In a DOM application a theme
token becomes a CSS custom property (one write restyles everything), per-item
data becomes an attribute set once, and app state becomes a class on a
container. The type error "this layout property reads state" has the same
shape as "this value would force a re-render of every row". Untested.

## Update: the shader spike on a real GPU

Run on hazel (Intel Iris Xe, Mesa, Chrome 157, DPR 1.25) with
`experiments/gpu-tiers/remote.html`, one run per row; raw numbers in
`experiments/gpu-tiers/results-hazel.json`. Times are to `idle`, so the shader
rows sit on the frame floor (16.7 ms = one frame): its real gain is at least
what is shown.

| | MapLibre 50k | shader 50k | instanced 50k | MapLibre 200k | shader 200k | instanced 200k |
|---|---|---|---|---|---|---|
| load | 1,313 ms | 83 ms | ~~43 ms~~ | 4,999 ms | 152 ms | 132 ms |
| route filter | 397 ms | 16.7 ms | 16.7 ms | 1,468 ms | 16.7 ms | 16.5 ms |
| theme switch | 399 ms | 33 ms | 33 ms | 1,483 ms | 33 ms | 33 ms |
| select a stop (max) | 80 ms | 17 ms | 17 ms | 222 ms | 17 ms | 18 ms |
| pan (frame gap) | 16.7 ms | 16.7 ms | 16.7 ms | 16.7 ms | 16.7 ms | 16.7 ms |

- **The result holds on hardware (non-instanced), and grows with size:** 16–31× on load, 24×
  on a filter and 12× on a theme switch at 50k; 33–38×, 88× and 45× at 200k.
  Filters and theme switches finish within one or two frames at both sizes.
- **The instanced columns are void.** The map showed nothing during the
  instanced runs on hazel, so those timings measured an empty draw. SwiftShader
  drew the same mode fine. Likely cause: every attribute was instanced,
  including attribute 0, which ANGLE's OpenGL backend on Mesa doesn't draw. The
  spike now pins a per-vertex corner attribute to location 0, and the runner
  checks that each mode drew pixels (`drawnPixels`) before trusting its timings.
  Re-run pending.
- **Main thread:** MapLibre's load is one 1.2 s task at 200k and selecting a
  stop costs a 207 ms task; the shader has no long task after load.
- **Not shown here:** only the data layer was drawn (no basemap or labels);
  worker time isn't measured by the remote runner; one integrated GPU, one run.

## Update: the `gpu` compile target (idea 1, built)

`Target.gpu()` turns the spike into a feature (`packages/style/src/Gpu.ts` and
`src/gpu/`; README section "GPU"; the demo's GPU tab). Circle and line layers
compile to tier-bound shaders drawn as MapLibre custom layers at their place in
the layer order; everything else stays a MapLibre layer and the report says
why. The same `Runtime.attach` calls drive both.

**Correctness (measured).** The generated GLSL, run with transform feedback in
headless Chromium, computes the same value as `Evaluate` for 106,848 property
values across the three gpu layers (random zooms, route filters, statuses,
themes): 0 mismatches (`smoke-gpu.ts`). A JS mirror of the shader IR matches
`Evaluate` on 900 random expressions × 20 environments (unit tests). The picture
matches MapLibre's: 0.19% of drawn pixels differ by more than 32/255, routes
included (the spike: 0.4%, circles only).

**Headless timings (measured, `pnpm bench:gpu`, SwiftShader, one run, time to
idle at z12, `fadeDuration: 0`).** The whole demo style, not one layer: labels
stay in MapLibre.

| | MapLibre 50k | gpu 50k | MapLibre 200k | gpu 200k |
|---|---|---|---|---|
| load | 898 ms | 279 ms | 3,382 ms | 1,129 ms (one 636 ms long task) |
| route filter | 346 ms | 38 ms | 1,179 ms | 65 ms |
| theme switch | 351 ms | 44 ms | 1,153 ms | 122 ms |
| select (median / max) | 22 / 69 ms | 21 / 36 ms | 58 / 185 ms | 63 / 116 ms |
| pan, frame gap | 16.7 ms | 16.7 ms | 50 ms | 50 ms |

- **Filters and theme switches** are 9–18× faster, as the spike said; what is
  left is frames (SwiftShader draws 200k circles in about 50 ms a frame).
- **Load is 3× faster, not 30×,** because the labels layer still needs the stops
  in MapLibre: setData hands them to MapLibre's worker (only the fields the labels
  read) and that serialisation is the 636 ms task at 200k. The gpu side itself is
  147 ms of main thread at 200k: building columns 97 ms, WebGL upload 26 ms.
  Per-feature attributes run as compiled closures, 5.5× faster than walking the
  tree with `Evaluate` (3.6 vs 20.6 ms for three attributes × 50k, Node,
  `scripts/bench-gpu-attributes.ts`).
- With the label fade on (MapLibre's default), a route filter takes ~316 ms on
  **both** targets: the labels read the same state key, so MapLibre runs its
  300 ms fade before `idle`, even below the labels' minzoom. The interactive tab
  keeps the fade and says so.
- Not measured here: real GPUs. `pnpm --filter demo serve:gpu-remote` serves
  `gpu-remote.html` for a run on hardware; it checks that each mode drew pixels
  before trusting its timings.

**Next.** ~~Keep label data out of MapLibre until the labels' minzoom; build
columns in a worker at 200k~~ (done, next section); fills (triangulation); per-feature stencil for translucent
lines.

## Update: the gpu target's load path

The 636 ms task was **not only MapLibre**. A CDP trace of the load
(`apps/demo/scripts/profile-gpu-load.ts`, V8 sampling profiler, 200k stops)
shows one task holding the whole synchronous `setData`: MapLibre's
`GeoJSONSource._sendWorkerUpdate` → `Actor.sendAsync`, i.e. its own
`serialize` walk over the GeoJSON plus `postMessage` (266 ms of a 462 ms task
in that run), *and* the gpu side's column build and upload (165 ms), plus GC.
MapLibre serialises a couple of `await`s into `setData`, so both land in the
same task. Both are now out of the load:

- **MapLibre's copy waits for its layers.** The compiler records, per MapLibre
  source, the zoom range its layers draw in (`compiled.gpu.maplibreZoom`; the
  stops: `[14, 24)`, the labels). `Runtime` keeps the data on the host below
  it and hands MapLibre the reduced fields when a `zoom` event enters it.
  Chosen over a viewport subset (re-sent on every pan, with label flicker) and
  a vector-tile path for the labels (right long-term, much larger change).
  The price: the hand-off now happens at the first zoom past z14, one task of
  ~420 ms at 200k (trace), and MapLibre tiles the stops from scratch then
  (z12→z14 to idle 3.6 s vs 1.8 s when the data was already there, on a busy
  machine). A side effect: route filters and theme switches no longer make
  MapLibre re-evaluate 200k stops for labels it doesn't draw.
- **Columns in a worker.** Packing the features the plan reads (typed
  columns; strings as one joined string) costs a few ms per field; posting the
  feature objects would cost ~130 ms of structured clone at 200k (Node
  `worker_threads`, measured), as much as building the columns. Packing and
  assembling the reply (ids, the id → index map) run in ~8 ms slices. The
  worker's output equals the main-thread build byte for byte (tests).
  **Total main-thread time for columns barely moves** (85 → 78 ms at 200k):
  closures moved to the worker, packing and the id index came in. What moves
  is task length. A GeoArrow source (the COGP spike) arrives packed already,
  which would remove most of what is left.

Headless (`pnpm bench:gpu`, SwiftShader, one run, time to idle at z12,
`fadeDuration: 0`, drawn pixels checked after every scenario;
`gpu-baseline` is the gpu target with columns on the main thread and the
stops handed to MapLibre at once, i.e. the path before this, load only). The
machine was shared (load average 5–14), so read ±20%; four full runs gave
200k gpu loads of 254–319 ms and baselines of 1,165–1,367 ms:

| | MapLibre 50k | gpu-baseline 50k | gpu 50k | MapLibre 200k | gpu-baseline 200k | gpu 200k |
|---|---|---|---|---|---|---|
| load to idle | 851 ms | 312 ms | 93 ms | 3,365 ms | 1,226 ms | 271 ms |
| longest main-thread task | 115 ms | 186 ms | < 50 ms | 726 ms | 703 ms | < 50 ms (40–55 in traces: the WebGL upload) |
| columns, main thread | | 39 ms | 33 ms (sliced) | | 85 ms | 78 ms (sliced) |
| columns, worker | | | 43 ms | | | 150 ms |
| WebGL upload | | 11 ms | 9 ms | | 38 ms | 37 ms |
| MapLibre hand-off | | 136 ms | at z14 | | 580 ms | at z14 (~420 ms task) |
| route filter | 351 ms | | 56 ms | 1,187 ms | | 93 ms |
| theme switch | 338 ms | | 40 ms | 1,191 ms | | 119 ms |
| select / hover (median) | 21 / 21 ms | | 22 / 21 ms | 57 / 57 ms | | 16 / 16 ms |
| pan, frame gap | 16.7 ms | | 16.7 ms | 50 ms | | 16.7 ms |

At 200k, select, hover and pan went from ~60 ms (the previous gpu numbers
above) to one frame: those 50 ms frames were MapLibre keeping the hidden
labels' 200k stops (feature-state updates, stops tiles cut on every pan), not
SwiftShader drawing circles, as the earlier update guessed. In two of four
full runs the 200k gpu hover or pan had a single ~1 s outlier, late in the
run (after three 200k pages), never in isolated runs; not explained.

What's left in the 200k load's longest task is the WebGL upload: on software
renderers the non-instanced path expands four vertices per feature on the main
thread (`Renderer.perVertex`, ~15–19 ms of it). That expansion could move to
the worker; on hardware (instanced) it doesn't run.

## Recommendation

1. **Do now, a day:** the property diff for theme and other restyles (idea 3).
   It removes every long main-thread task the profile found in the library's
   own code. Also stop setting `fadeDuration: 0` in the benchmarks that involve
   labels, or state it beside each number.

2. **Worth a real investment: a `gpu` compile target for data layers (idea 1).**
   It is the one result that changes what the library is. Everything below
   MapLibre gained a frame or 10–15%; this gains 10–45× on load, filter and
   theme, and it comes directly from the dependency types the project already
   has. Scope it as a hybrid: MapLibre keeps the basemap and text, stagemap
   draws the stateful, data-driven layers. Before committing, repeat
   `gpu-tiers/run.ts` on a hardware GPU and a mid-range phone; nothing here
   measured real GPU cost.

3. **Worth a week if labels matter to the product:** precomputed placement
   (idea 2), with quarter-zoom levels to smooth density.

4. **Not worth pursuing on their own:** moving MapLibre's work off the main
   thread (it uses about 1 ms a frame), WebGPU compute, and further work below
   MapLibre's tile pipeline. The worker renderer (idea 4) is real but only as a
   consequence of idea 1.

## Reproducing

From `experiments/`, inside the dev shell (`nix develop -c …`):

```sh
node lib/probe-gpu.ts                                  # WebGL renderer, WebGPU, OffscreenCanvas
STAGEMAP_MAPLIBRE_DEV=1 node profile/run.ts            # the profile; --n, --vis, --fade, --only, --top, --other
node gpu-tiers/run.ts                                  # idea 1 and 3 → gpu-tiers/results.json
STAGEMAP_MAPLIBRE_DEV=1 node labels/run.ts             # idea 2 → labels/results.json
node offscreen/run.ts                                  # idea 4 → offscreen/results.json
```
