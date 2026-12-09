# PocketJS and stagemap

Research notes: what [PocketJS](https://github.com/pocket-nexus/pocketjs) (MIT)
opens up for stagemap, with four small toys that run stagemap's demo style on
PocketJS's own core.

Each claim is marked **read** (taken from PocketJS's code or docs, with the
file), **measured** (a run in this repository, with the command) or
**speculation**.

## In short

- **The demo style runs on PocketJS's Rust core today**, in Node and in a
  browser, with no PocketJS toolchain: the published npm package ships the core
  as WebAssembly, and it can be driven without a guest app.
- **A map session is a 158-byte tape.** Replaying it gives the same 360 frames,
  bit for bit, in Node, in Node under sleeps and forced GC, and in Chromium. A
  fork diverges at exactly the frame it was cut.
- **PocketJS has homes for four of stagemap's five tiers, and none for zoom.**
  Status maps onto its baked style variants especially well: one call, and the
  core tweens the change itself.
- **One node per feature does not fit a handheld; cooked tiles do.** 600 stops
  need 1,574 nodes against a gate of 145. The same map cooked into PocketJS's
  indexed tiles needs 11 nodes and 0.9 MB for six zoom levels, and a theme
  switch or route filter is a 1 KB palette.

## How to read the numbers

- PocketJS is `@pocketjs/framework` **0.17.0** from npm, fetched by
  `experiments/pocketjs/fetch.ts` (3.6 MB, checked against npm's integrity
  hash). Source references are to `pocket-nexus/pocketjs` at `bbe698f`
  (2026-12-08), `pocket-nexus/pocket-map` and `pocket-nexus/ax333`, shallow
  clones read on 2026-12-09.
- The toys drive the core in **harness mode**: the `ui.*` operations a guest
  would call, issued from our own TypeScript. PocketJS's QuickJS guest, its
  Solid renderer, its `frame()` transaction, its effect shell and its build
  tool are **not** exercised. What is exercised is the retained tree, the style
  table, layout, animation, hit testing and the software rasteriser.
- Times are this desktop's (Node 24, wasm). They say nothing about a 333 MHz
  PSP, where PocketJS draws with the GPU and runs JavaScript in QuickJS.
- The data is the demo's synthetic Cairo network: 12 routes, 600 stops unless
  stated, on a 480 × 272 screen (the PSP's).

## Part 1: how PocketJS works

All **read**.

**One Rust core, a guest that only issues operations.** A JavaScript guest
(QuickJS on a PSP, the host engine in a browser) calls `ui.*` operations; a
`no_std` Rust core keeps a retained tree, lays it out with flexbox, advances
animations and emits a draw list (`docs/DESIGN.md`, `engine/core/src/`).
`contracts/spec/ui-ops.ts` defines 61 operations: `createNode`, `setStyle`,
`setProp`, `loadStyles`, `setFocus`, `setActive`, `hitTest`, `uploadTexture`
and so on. There are three node types: view, text and image
(`contracts/spec/spec.ts`, `NODE_TYPE`).

**Styles are a baked binary table.** `framework/compiler/tailwind.ts` compiles
every Tailwind-subset class literal to a record of `styles.bin` (magic `DCST`):
a base block of (property, value) pairs, optional `focus:` and `active:`
variant blocks, and an optional transition. Keyframe animations are baked to
per-property segments with frame-exact endpoints, so "the core never sees
percentages, calc() or cubic-bezier strings" (`spec.ts`, "ANIM TABLE"). A
literal that the compiler cannot bake is an error: `rounded-full` without a
pinned width and height does not compile.

**The draw list is small and closed.** Ten operations: `RECT`, `GRAD_RECT`,
`GLYPH_RUN`, `TEX_QUAD`, `SCISSOR`, `SCISSOR_POP`, `TRI`, `TEX_TRI`,
`TEXT_RUN`, `TEXT_RUN_XF` (`spec.ts`, `DRAW_OP`). "The set below is closed per
DrawList version; core and backend ship together." The core clips on the CPU,
so backends never clip. There is no polygon or path operation.

**The hot path is deliberate.** `framework/src/hot.ts` writes numeric props
straight to the core, because a reactive update costs "~8 ms for one signal
with four subscribers" on PSP hardware, against "~50 µs" for one operation.
Transforms are paint-only: they skip layout.

**Time is the frame counter.** One `frame(buttons)` call is one transaction;
the core then takes fixed 1/60 s ticks. No wall clock, no promises in app code:
results of effects are delivered at frame boundaries
(`docs/DETERMINISM.md`, `framework/src/clock.ts`, `framework/src/effects.ts`).
`programs/sim/sim.ts` is a host with no screen that records a hash of every
frame; `tools/tape.ts` records, replays and asserts input tapes.

**Tiles are indexed, streamed and palette-shared.** A `TILESET` entry is a grid
of CLUT8 tiles that share **one 1 KB palette**, PackBits-compressed, with solid
tiles stored as a palette index (`spec.ts`, "TILESET pak entry").
`framework/src/deepzoom.ts` is the viewer: an overview level that is never
evicted, an active level whose tiles are mounted imperatively, and three hot
prop writes per frame for the camera. Its header names Pocket Figma's cooker as
a producer of this format.

**Other frameworks mount through an adapter.** `framework/src/adapter.ts` is
the public SDK. `ax333/adapters/effect-ui/PocketHost.ts` implements
`@effect/ui`'s `Renderer.Host<NodeMirror>` on it, with `view`, `text` and
`image` tags (`Pocket.ts`). In AX333's table the Effect UI adapter passes the
real-PSP 60 fps gate on all four tasks (`ax333/README.md`).

**AX333 states a device budget in three numbers.** Operations per idle frame,
operations per active frame, live nodes: 12 / 220 / 400 (standard),
1 / 25 / 145 (hard), 0 / 18 / 125 (extreme), on a PSP with an 8 MB arena
(`ax333/lib/difficulty.ts`).

**The wgpu renderer is one pipeline.** `gfx/wgpu/pocket-wgpu-render/src/` has a
single 64-line shader (`ui.wgsl`) and one render pipeline (`pipeline.rs`). It
draws the draw list; it has no notion of a per-layer shader.

**MicroTS** compiles Solid and Vue views, and a subset of TypeScript models, to
Rust, so a native build runs "without a guest engine". Status: in development
(`microts/README.md`).

### How Pocket Map draws

All **read** (`pocket-map/docs/VECTOR_MAP.md`, `docs/ARCHITECTURE.md`,
`host/vector-geometry.ts`, `app/map-view.tsx`).

- **A paired Mac does everything but draw.** It fetches Shortbread vector
  tiles, decodes them, styles, simplifies, triangulates, and sends a bounded
  mesh: at most 4,096 vertices and 2,048 triangles, 36,880 bytes. The device
  holds 40 tiles and draws.
- **The style is seven constants in the provider.** `LAND`, `WATER`, `PARK`,
  `BUILDING`, `ROAD`, `EDGE`, `MAIN` in `host/vector-geometry.ts`, plus a
  `roadWidth(kind, z)` function. Each triangle carries its colour. The "style
  revision" is part of the tile's identity, so a style change invalidates
  every tile.
- **Zoom is a transform.** z14 geometry is reused up to display z18 by scaling
  one world node (`hot.prop(world, "scaleX", …)`). The docs say so plainly:
  no "arbitrary zoom-dependent style expressions. Prepared road widths scale
  with the geometry."
- **Labels are live nodes.** At most 12, placed on the device.
- **The mesh path is not in PocketJS's main branch.** Pocket Map pins PocketJS
  at `e2226e8` (2026-09-07, fetched from `pocket-stack/pocketjs`). That commit
  has a `MESH` draw operation (number 11: handle, affine transform, clip) and
  `prepareMesh` in `tools/offload-wire.ts`. `main` at `bbe698f` has neither:
  `DRAW_OP` ends at 10 and no file under `contracts/` or `framework/src/`
  defines a mesh resource. On `main`, a map can be drawn with boxes or with
  textures.

## Part 2: where the two align, and where they conflict

| stagemap | PocketJS | Fit |
|---|---|---|
| Static and theme: folded at compile time | Props of a style-table record | **Direct.** A theme is another table. Measured: one `loadStyles` restyles every live node. |
| `feature:<source>`: baked by `Split` where tiles are made | Which record a node points at; or pixels of a cooked tile | **Direct.** PocketJS has no data-driven styling at run time, so baking is the only option. |
| `status:<source>`: feature-state | `focus:` and `active:` variant blocks, switched by `setFocus` / `setActive` | **Better than MapLibre.** One call, and the core tweens it. Limit: two variants plus the base in 0.17.0. |
| `state`: one uniform or `global-state` | Nothing direct | **Needs a compiler decision.** Group by visibility class (one `display` write per group), or put the class in the palette. |
| `zoom`: interpolated per frame | Nothing. Levels plus one transform | **Conflict.** A size follows 2^(z − level), not its curve. Measured: up to 62% off at the end of a level for the demo style. |
| `Split` plan, `TileService` placements | Pocket Map's provider on the Mac; `TILESET` cookers | **Same idea, less general.** Pocket Map's provider is a hand-written `prestyled` tier with the style in code. |
| `Recorder`, Elm-style messages | Tapes, the sim host, frame hashes | **Aligned.** stagemap records calls; PocketJS records inputs and pixels. Together: one tape, two logs. |
| Cost report | AX333's three budgets | **Aligned.** stagemap counts per-state costs; AX333 says what a device allows. |
| Effect runtime, fibers, promises | "An app never awaits a promise" | **Open.** The Effect UI adapter does run on a PSP, so it is workable; how Effect's scheduler interacts with frame-boundary delivery was not studied here. |
| Node, pnpm | Bun for all tooling | Friction only. Harness mode avoids it. |

## Part 3: what was built

Four toys under `experiments/pocketjs/`. All **measured**; every number below
is in a `results.json` next to the script that produced it.

```sh
cd experiments
node pocketjs/fetch.ts                    # once: PocketJS 0.17.0 → pocketjs/vendor/ (git-ignored)
node pocketjs/target/run.ts               # toy 1
node --expose-gc pocketjs/tape/run.ts     # toy 2; `node pocketjs/tape/run.ts --assert` checks the golden
node pocketjs/cook/run.ts                 # toy 3
node pocketjs/web/run.ts                  # toy 4 (headless Chromium)
node pocketjs/budget.ts                   # the device verdict
pnpm exec vite --port 0                   # then open /pocketjs/web/index.html to drive it by hand
```

(Or `pnpm --filter experiments pocketjs:target` and friends. From the repo
root, prefix with `nix develop -c`.)

### Toy 1: a `pocketjs` target for the staged style (`target/`)

`Lower.ts` turns the demo's paper, route casings, route lines and stop dots
into a `Plan`: a `styles.bin` written by PocketJS's own encoder, and a list of
boxes. `Scene.ts` applies it to the core.

| Tier | Where it lands |
|---|---|
| static, theme | props of a record |
| feature | evaluated once at lowering: which record, and the box |
| status | the record's `focus:` (Hovered) and `active:` (Selected) blocks, with a 120 ms transition |
| state | nodes grouped by the fields `visibleWhen` reads (the route): 36 groups |
| zoom | sampled at the level; one world transform in between |

A stop is a rounded box. A line segment is a rounded box turned about its
centre. Radii are rounded to 0.25 px so stops share records.

- **It is correct where it can be checked.** For the 139 on-screen stops whose
  box overlaps no other, the pixel at the centre is the colour stagemap's
  `Evaluate` gives, and the core's `hitTest` returns that stop: 139 of 139.
- **The table is tiny.** 600 stops and 936 segments share 48 records, 4,162
  bytes. 7,371 expression evaluations happen at lowering, none on the device.
- **Interactions cost a handful of operations.**

  | Interaction | Core operations (600 stops) |
  |---|---|
  | pan or zoom inside a level | 3 `setProp` |
  | route filter | 36 `setProp` (one per group) |
  | hover one stop, select another | 1 `setFocus` + 1 `setActive` |
  | theme | 1 `loadStyles` |
  | level change | about 9,700 (the tree is rebuilt) |

- **Status needs no JavaScript after the call.** The hovered stop's pixel goes
  from the warning red to the accent orange over six frames, tick by tick, and
  ends at the colour `Evaluate` gives for `Hovered`.
- **A theme is one operation.** Loading a table lowered with the dark palette
  changes every live node; the result equals re-pointing every node by hand.
- **Zoom is the weak point.** Between level 12 and 13 the demo's sizes should
  grow by about a quarter and instead double: line widths end up 59–62% too
  large and stop radii 56% (`report.zoom`). Compare `shot-z12-light.png` and
  `shot-z12.6-light.png`.
- **It does not scale.** Memory grows by about 3 KB of wasm heap per node:
  5.3 MB at 600 stops, 9.4 MB at 2,000, 33.6 MB at 10,000, which is more than
  a PSP has. Software raster time goes from 2 ms to 18–23 ms a frame.
- **Picking is by box.** `hitTest` tests border boxes (`ui-ops.ts`), so a
  circle is picked as its bounding square.

### Toy 2: a map session as a tape (`tape/`)

`Session.ts` is the map written as PocketJS writes an app:
`model = update(model, message)`, messages derived from one button mask per
frame, then one fixed tick of the core. The same messages also go through
`Runtime.attach(Recorder.make(…))`, so each frame yields a PocketJS frame hash
**and** the MapLibre calls the web target would have made.

The recorded journey is six seconds: pan, select a stop, zoom across a level,
filter to one route, go dark, pan back.

| Run | Result |
|---|---|
| tape | 360 frames, 14 entries, 158 bytes of JSON |
| replay in a fresh core | no divergence; final pixels equal |
| replay with real sleeps, allocation churn and forced GC between frames | no divergence |
| fork at frame 150 (different buttons from there) | first divergent frame: 150 |
| fork that rewrites the same input redundantly | no divergence |
| replay time | 0.64 s for the 6 s session, hashing every frame |
| MapLibre calls over the session | 26 (`results.json`, `maplibreLog`) |
| PocketJS operations over the session | 30,245, of which 29,052 in the three frames that build a level |

`golden.json` holds the 360 hashes; `--assert` exits 1 at the first divergent
frame. This is PocketJS's "session golden" (`tools/tape.ts`), applied to a map.

What it does not show: MapLibre itself is not deterministic (workers, tile
arrival, fades), so on the web target a tape pins down the **calls**, not the
pixels.

### Toy 3: cooking (`cook/`)

`Cook.ts` rasterises the same layers into `TILESET` pyramids, 256 px CLUT8
tiles, written to the layout in `spec.ts`. The idea worth keeping is what a
palette index means. A pixel stores a **slot**, not a colour:

```
slot = (the colour under every theme, the visibility class of the feature)
```

So static, feature and zoom tiers become pixels; theme and state become the
palette; status stays out of the tile.

- **The bytes are valid and the core draws them exactly.** Every textured tile
  reads back equal through a reader that follows PocketJS's
  `framework/src/tiles.ts` step for step. Uploaded as `PSM_T8` textures and
  drawn by the core, all 130,560 screen pixels equal a palette lookup of our
  indices, under the light palette and under the dark one.
- **The pyramid is small.** Levels 10–15 over the demo's extent:

  | Stops | Slots (of 256) | z10–z15 | of which z15 | Same tiles as RGBA |
  |---|---|---|---|---|
  | 600 | 36 | 0.94 MB | 0.51 MB | 98 MB |
  | 10,000 | 37 | 1.60 MB | 0.88 MB | 104 MB |
  | 50,000 | 37 | 2.42 MB | 1.45 MB | 108 MB |

  For comparison, the README's pre-styled PMTiles for z0–14 are 230 KB at 10k
  stops and 830 KB at 50k. Vector tiles are smaller; cooked tiles need no
  parser, no tessellation and no expression evaluator on the device.
- **Memory on the device is flat.** At most 9 tiles are resident on a 480 × 272
  screen, 0.6 MB of textures, whatever the stop count. The wasm heap is 2.3 MB.
- **A theme switch is a palette.** 1 KB changes; the 6 tiles on screen are
  re-uploaded (19 operations, 0.4 ms here). Nothing is cooked again.
- **A route filter is also a palette, with a visible flaw.** Hidden classes map
  to the paper colour. Where a hidden feature was painted over a visible one, a
  hole remains: 633 pixels differ from an exact re-cook that draws 5,660
  (`shot-z12-route-filter.png`). The palette cannot bring back what was painted
  over. stagemap's pick tiles already solve this for ids by keeping the topmost
  feature *per visibility class*; the same trick would cost one plane per class.
- **Zoom between levels has the same error as toy 1**, but it is now the error
  of scaling a bitmap, and each level is exact at its own zoom.

### Toy 4: the same tape in a browser (`web/`)

`page.ts` runs `Session.ts` on a canvas: arrow keys pan, `W`/`Q` zoom, `S`
filters, `T` switches theme, `X` selects. The keys held each frame are the
tape, and the page can save it.

`run.ts` replays `tape/tape.json` in headless Chromium 158 and compares with
the hashes Node recorded: **360 of 360 frames equal**. The core's output does
not depend on the host.

### The device verdict (`budget.ts`)

Both lowerings against AX333's gates (`budget.json`):

| | Nodes | Pan | Route filter | Theme | Level change | standard (12/220/400) | hard (1/25/145) | extreme (0/18/125) |
|---|---|---|---|---|---|---|---|---|
| node tree, 600 stops | 1,574 | 3 | 36 | 1 | 9,707 | over: nodes, level change | over: nodes, route filter, level change | over |
| cooked tiles, 600 stops | 11 | 3 (24 across a tile edge) | 19 | 19 | not measured | fits | fits | over: tile edge, route filter, theme |

**Speculation**, from `hot.ts`'s 50 µs per operation: on a PSP the node tree's
route filter would cost about 2 ms and its level change about half a second.

## Part 4: ideas, ranked

1. **Tape tests for map sessions.**
   - *Mechanism.* Write interactions as `update(model, message)` and drive them
     from a tape; assert equality of the `Recorder` log, and of frame hashes
     where a deterministic renderer exists.
   - *Why.* stagemap's browser runs wait for `idle` under timeouts and compare
     by eye or by tolerance. A tape test is an equality, and a failure names a
     frame.
   - *Evidence.* Toys 2 and 4: measured.
   - *Effort.* Small. The `Recorder` half needs no PocketJS at all.

2. **Slot palettes: theme and state as a lookup table, in any raster output.**
   - *Mechanism.* Bake feature and zoom tiers into indices; keep theme and
     state in a 256-entry table. It is `Split`'s "theme token stored as a name"
     taken to pixels, and the sibling of `gpu-tiers`' "status → texels".
   - *Why.* Pick tiles, cooked tiles and a GPU renderer could share one slot
     table. On the web the same table is a 256 × 1 texture.
   - *Evidence.* Toy 3: measured, including the hole it leaves for state.
   - *Effort.* Medium: a `clut8` encoding for `TileBackend`, and one plane per
     visibility class to remove the holes.

3. **A device budget in the compiler's cost report.**
   - *Mechanism.* `Compile.compile(style, { budget })` with nodes, operations
     per frame and bytes; the report says which interaction breaks which limit,
     and which lowering fits.
   - *Why.* The budget chooses the staging. Here it chose cooked tiles over
     nodes before either ran on a device.
   - *Evidence.* `budget.ts`: measured counts against AX333's published gates.
   - *Effort.* Small for the report; the budgets per renderer are the work.

4. **Cooked base map plus live nodes for status.**
   - *Mechanism.* Tiles for everything; a node only for a hovered or selected
     feature, using the variant blocks of toy 1.
   - *Why.* It keeps what each toy does well: flat memory, and status with one
     call and a native tween.
   - *Evidence.* Both halves measured separately; the combination was not
     built. Speculation that it fits the hard gate: 11 nodes plus a few.
   - *Effort.* Medium.

5. **Zoom as a staged tier: levels, with a stated error.**
   - *Mechanism.* The compiler samples zoom curves per level and reports the
     worst error between levels; half-levels where the error is too large.
   - *Why.* Every renderer without per-frame expression evaluation needs this,
     MapLibre Native's older targets included.
   - *Evidence.* The 56–62% figure: measured. Half-levels: speculation.
   - *Effort.* Small to medium.

6. **A `pocketjs` target for small layers.**
   - *Mechanism.* Toy 1 as a real `Target`, for layers of up to about a hundred
     features.
   - *Why.* Overlays, pins, a selected route.
   - *Evidence.* Toy 1: measured, with its limits.
   - *Effort.* Medium.

7. **One effect-ui map component on three hosts.**
   - *Mechanism.* The seam is not `Runtime.MapLike`: PocketJS has no
     `setPaintProperty`. It is one level up, where toy 2's `view` turns a model
     into target calls. An `@effect/ui` component would own the model and pick
     the lowering per host.
   - *Evidence.* The adapter exists and runs on a PSP: read. No map component
     was built: speculation.
   - *Effort.* Large. It needs a real guest bundle built with PocketJS's Bun
     tooling.

8. **`gpu-tiers` in a core PocketJS owns.**
   - *Mechanism.* A mesh whose triangles carry a slot, plus a palette, gives
     theme and state as one upload on the GPU path too.
   - *Why not yet.* The wgpu renderer is one pipeline over a closed draw list;
     the mesh operation exists only in the commit Pocket Map pins. A
     shader per layer would be a native module, upstream.
   - *Evidence.* Read only. Speculation.
   - *Effort.* Large, and not ours alone.

9. **stagemap as Pocket Map's provider.**
   - *Mechanism.* Replace the seven colour constants and `roadWidth` with a
     `Split` plan evaluated on the Mac.
   - *Evidence.* Read only. Speculation.
   - *Effort.* Medium, in someone else's repository.

10. **`Expr` to Rust through MicroTS's back end.** `Expr` is a closed, typed
    algebra, smaller than the TypeScript subset MicroTS admits. Speculation;
    MicroTS is in development.

## What was not done, and why

- **PocketJS was not built from source.** It needs Rust 1.98.1 with the
  `wasm32-unknown-unknown` target and Bun. Not attempted, because the npm
  package ships the built core.
- **No real PocketJS guest ran.** No QuickJS, no Solid, no `frame()`
  transaction, no sim host, no effect shell. That needs the package's Babel,
  Vue and Solid dependencies and Bun; harness mode was the shorter honest path.
  The determinism shown is the core's and our fold's, not the framework's.
- **Nothing ran on a device or an emulator.** No PSP, PPSSPP or 3DS figure here
  is ours.
- **The mesh path was only read.** It is not in the published package.
- **Pocket Figma was not cloned.** What is said about it comes from PocketJS's
  README and `deepzoom.ts`.
- **Labels, fills and symbol layers are not lowered.** Circles and lines only.
- **The hover variant** in `main`'s format is not in 0.17.0's encoder; Hovered
  uses `focus:`, so only one feature can be hovered.

## Recommendation

1. **Adopt the tape now** (idea 1), on the `Recorder` alone. It costs little
   and makes the Targets tests exact.
2. **Add the device budget to the cost report** (idea 3) and **report zoom
   error per level** (idea 5). Both are compiler work that pays on every
   non-web target.
3. **Treat slot palettes as the next spike** (idea 2): one table shared by pick
   tiles, cooked tiles and the `gpu-tiers` shader, with the per-class plane
   that removes the holes.
4. **Do not build a node-per-feature PocketJS target** beyond small overlays.
   If a handheld map is wanted, build idea 4 as a real PocketJS guest, and
   expect the cost to be PocketJS's toolchain, not the style.
