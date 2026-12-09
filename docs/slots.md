# Palette slots

A spike in `experiments/slots/`, following idea 2 of `docs/pocketjs.md`.
The idea: anything stagemap produces as pixels or as per-feature values
stores a **slot index**, not a colour. A small palette resolves slots to
output, so a theme switch or a state change rewrites the palette and
nothing else.

The PocketJS "cook" toy showed this for pre-rendered tiles, with one flaw: a
route filter leaves holes where a hidden feature covered a visible one. This
spike asks three questions:

1. How do we fix the holes?
2. Can one slot table serve cooked tiles, pick tiles and the GPU shader?
3. What does it win?

Every claim is marked **measured** (a run here, numbers in a results file),
**read** (taken from code in this repository) or **speculation**.

## In short

- **The holes are fixable, and the exact fixes cost little.** One plane
  gets up to 62% of the drawn pixels wrong after a route filter. Three
  schemes are exact in every state:
  - one plane per visibility class, with a draw order;
  - a per-pixel stack of candidates;
  - an 8-bit plane plus a sparse patch.

  The plane-plus-patch scheme keeps the CLUT8 path and costs 1.3–1.7× the
  bytes of the one plane (PackBits).
- **One slot table serves all three consumers.** A slot is the *residual*
  of a feature's colour and visibility expressions: what is left after
  `Split`'s cut has substituted the feature's values. The demo style needs
  **48 slots and 12 visibility classes**. The same table drives a cooked
  plane, a pick tile and a shader that draws the same pixels as `gpu-tiers`
  (0–2 pixels off by 1/255, out of 786k).
- **The wins differ by consumer.**
  - Cooked tiles: large. A theme switch or route filter costs 0.01–0.07 ms
    of palette work, against 5–45 ms to re-render 9 tiles.
  - GPU: modest. Vertex bytes drop 30% (80 → 56 per feature) and the shader
    gets smaller, but a theme or filter update uploads more bytes (a
    palette instead of a uniform).
  - Pick tiles: none. They cannot usefully share the cooked plane: a
    unified tile is only 1.3% smaller than the two separate tiles.

## The mechanism

`experiments/slots/Slots.ts` (**read**, the spike's own code).

1. **Choose the palette properties.** For each layer, these are the
   palette-carried properties (fill, stroke colour, stroke width, opacity)
   plus `visibleWhen`.
2. **Substitute the feature.** Every maximal feature-only subtree is
   replaced by its value for one feature. This is the same test as
   `Split`'s cut, with one change: a subtree that contains a theme token
   is descended into, not evaluated, as `Split` does when it bakes token
   names. The result is then constant-folded.
3. **Read off the residual.** What remains reads only theme tokens, state,
   status and zoom: the runtime tiers.
4. **Assign slots.** Features whose residuals print the same share a slot.

```
stop R3, metro, load 0.4  →  fill    = match(status; Idle: token(accent), Hovered: token(accent); token(accent))
                             stroke  = match(status; …; darken(token(accent), 0.35))
                             width   = match(status; Idle: 0.5, Hovered: 2; 3)
                             visible = any(state(selectedRoute) == null, "R3" == state(selectedRoute))
```

| Tier | Lands in |
|---|---|
| static, feature | which slot: what a pixel, a pick entry or a vertex stores |
| theme, state | the palette: one row per slot |
| status | a palette column per tag; the consumer picks the column per feature (GPU), or leaves status out (cooked tiles) |
| zoom | baked where the consumer is zoom-banded (tiles); otherwise the residual reads zoom and the palette depends on it |

Rows with the same visibility residual form a **visibility class**. These
are the classes `@stagemap/pick` already uses to keep stacks short.

**The explosion guard.** `make` first counts the distinct values of each
feature-only subtree over the data. A subtree with more values than
`budget` (64 by default) becomes a **hole**: it stays a per-feature
attribute, and the residual reads it. A residual with a hole cannot be
resolved from the palette alone, and the table reports that.

## Question 1: fixing the holes

**Measured**: `node slots/run.ts`, results in `slots/results.json`.

### Setup

- The demo's paper, route casings, route lines and stop dots: 600, 10k and
  50k stops.
- The 3 × 3 tiles of 512 px around the centre at z12 and z14, in MapLibre's
  pixel convention, as pick tiles use it.
- Each scheme is compared with a **re-render**: the painter's algorithm over
  only the visible elements. The comparison covers 13 states (no filter,
  then each of the 12 routes).
- Coverage is binary at pixel centres (no antialiasing), and every colour
  is opaque.

### The schemes

| | What a pixel stores | Lookup after a state change |
|---|---|---|
| **A** one plane (the toy) | topmost (slot, role) entry, 8-bit | CLUT; a hidden entry becomes the paper |
| **B** one plane per class | per class: entry + draw order | highest order among visible classes |
| **B0** | per class: entry only | classes composed in a fixed order |
| **C** candidate stack | topmost entry of each class, up to depth *d* (`@stagemap/pick`'s `Raster.rasterize`, unchanged) | walk the stack to the first visible entry |
| **D** stack palette | an index into the distinct stacks | each stack resolved to one colour, then a CLUT |
| **E** A + patch | A's plane, plus a stack id only where a stack holds more than one class | CLUT for A, then the resolved patch stacks written over it |

### Exactness

Pixels that differ from a re-render, summed over 9 tiles, in the worst of
the 13 states:

| Stops, zoom | A | B | B0 | C/D, depth 4 | C/D, depth 8 | E |
|---|---|---|---|---|---|---|
| 600, z12 | 674 | **0** | 1,377 | 0 | **0** | **0** |
| 600, z14 | 1,091 | 0 | 2,097 | 0 | 0 | 0 |
| 10k, z12 | 4,011 | 0 | 451 | 0 | 0 | 0 |
| 10k, z14 | 4,203 | 0 | 6,072 | 0 | 0 | 0 |
| 50k, z12 | 6,039 | 0 | 0 | 573 | 0 | 0 |
| 50k, z14 | **34,490** | 0 | 4,140 | 220 | 0 | 0 |

- A's error matches the toy's: 674 at 600 stops, z12, against the toy's 633
  on its own grid.
- A's error is large against what remains drawn. At 50k stops and z14, a
  one-route filter leaves 55k–72k drawn pixels; under route R1, A gets
  34,490 of 55,919 wrong (62%).
- B0 shows that per-class planes **need the draw order**: stops of
  different routes interleave in data order.
- Depth 4 truncates where more than 4 classes overlap (470–765 pixels at
  50k); depth 8 never truncated here. The longest stack was 6.
- Merging stacks that resolve identically under every reachable state
  (`minimalGlobal`) gave **no reduction**. With one route selectable at a
  time, the stack set is already minimal.

### Bytes

Bytes per 512 px tile, PackBits / gzip in KB:

| Stops, zoom | A | E | D (per-tile index + stack table) | C in pick's wire format (gzip) | B0 | B |
|---|---|---|---|---|---|---|
| 600, z14 | 13.2 / 4.7 | 18.0 / 5.7 | 22.4 / 5.4 | 5.2 | 51.3 / 7.1 | 181.6 / 17.1 |
| 10k, z14 | 24.2 / 11.3 | 33.4 / 14.6 | 39.3 / 13.4 | 14.0 | 60.9 / 14.8 | 222 / 37.1 |
| 50k, z12 | 27.4 / 11.5 | 37.1 / 15.5 | 39.8 / 14.7 | 15.0 | 59.2 / 14.9 | 191 / 49.7 |
| 50k, z14 | 38.3 / 17.5 | 66.2 / 28.3 | 88.4 / 25.8 | 26.8 | 86.2 / 25.0 | 334 / 72.1 |

- **A tile has more than 256 distinct stacks.** It has 290 to 3,157,
  depending on data and zoom, so D cannot be an 8-bit tile. It needs 16-bit
  indices (R16UI on the web). PocketJS's `TILESET` is CLUT8 only (read,
  `docs/pocketjs.md`).
- **E keeps the 8-bit plane for every pixel.** Its patch covers only the
  overlap pixels: 4–8% of drawn pixels, 18% at 50k z14. The patch can
  itself have more than 256 distinct stacks per tile (up to 3,084), so the
  patch plane is 16-bit, but it is mostly zeros.

### Costs

In ms for the 9 tiles, Node, median of 5. "Palette" is what a CLUT consumer
pays: a GPU texture, or PocketJS's `PSM_T8` upload. "Expand" is producing
RGBA pixels on the CPU.

| 50k stops, z14 | Route filter | Theme switch |
|---|---|---|
| re-render | 4.8 (only one route is left to paint; going back to "all" costs like a theme) | 33.1 |
| A | palette 0.01 · expand 2.6 | palette 0.03 · expand 2.6 |
| E | palette 0.06 · expand 2.7 | palette only (theme never touches the patch) |
| D (depth 8) | palette 0.07 · expand 2.4–7.8 | palette 0.06 |
| C (depth 8) | compose 8–19 | — |
| B / B0 | compose 1.5 / 0.9 | — |

Making the planes costs 30 ms (A), 86 ms (B) and 154 ms (C/D) for the 9
tiles, once, where tiles are made.

**Verdict on question 1:**
- **E** for CLUT8 targets: exact, an 8-bit plane, and a state change
  touches only the palette and the patch pixels.
- **D** (or C in pick's wire format) where 16-bit indices are fine: the
  smallest exact tile under gzip.
- **B** is exact but 4–10× larger.

## Question 2: one slot table for three consumers

**Measured** for the counts; the code for each consumer is in the spike.

| Consumer | Uses | Where |
|---|---|---|
| cooked tiles | `slotOf` for every element; (slot, role) pairs index the CLUT; visibility classes rank the candidate stacks | `Planes.ts` |
| pick tiles | the same visibility classes, passed to `@stagemap/pick`'s rasterizer; a slot's `visible` resolves a candidate | `run.ts`, "pick tiles" |
| GPU shader | `a_slot` (u16) per feature; the palette as an RGBA32F texture, rows = slots, columns = role × status tag, + `visible` | `Shader.ts`, `gpu/page.ts` |

- **The demo style needs 48 slots.** The 600-stop data set uses 47. They
  break down as:
  - 12 casings (one colour, × 12 routes);
  - 12 lines (each route has one mode);
  - 24 stop rows (each route's mode colour, or the warning colour, × 12).

  That makes 12 visibility classes, 8 distinct colour residuals, and 72
  cooked (slot, role) entries.
- **The GPU palette is small.** The stop layer uses 24 of the rows; its
  palette texture is 10 × 24 texels, 3,840 bytes. Building the table for
  50k stops took 28 ms in Chromium.
- **Pick's classes fit the slot table's.** Pick computes classes as layer +
  column values: 24 here. Each maps onto exactly one of the slot table's 12
  (`pickClassesFitSlotClasses: true`). The slot table's classes are coarser
  because they ignore the layer. That is still exact for drawing and for
  picking, as long as pickable and non-pickable elements are kept apart
  (the unified tile uses class × pickable).
- **The shader draws the same pixels.** On one canvas, with the same data,
  camera and fragment shader, the slot shader and `gpu-tiers`' compiled
  shader drew the same number of pixels in all 5 poses: light, dark, a
  route filter, and 267 or 2,000 stops selected or hovered. At most 2
  pixels differed, by 1/255. With 2,000 stops selected or hovered, 1,163
  pixels differed, by 1/255. These are the darkened selected stroke: the
  palette stores it rounded to 8 bits (`Color.format`), while
  `gpu-tiers` computes it in float. Run: `slots/results-gpu.json`.

### When slots explode

**Measured**: `variants.ts`, 50k stops. Each variant is one edit to the
stop dots.

| Variant | Slots, no budget | Slots, budget 64 | Hole | Classes | Factored (colour + classes) | Most slots in one z14 tile |
|---|---|---|---|---|---|---|
| demo | 48 | 48 | — | 12 | 20 | 48 |
| `when(load > state(minLoad), …)` | **9,922** | 36 | `load` (2,590 values), fill | 12 | 2,984 → 19 | 2,983 → 36 |
| visibility `id != state(hiddenStop)` | **50,024** | 48 | `id` (50,000 values), visible | 50,012 → 24 | 50,020 → 32 | 4,133 → 48 |
| colour ramp over `load` | **9,922** | 36 | `clamp(load)`, fill | 12 | 2,606 → 17 | 2,983 → 36 |
| route × 20 districts, two state keys | 504 | 504 | — | 252 | 260 | 436 |

**Slots are a product.** A slot row is (feature-determined colour
residual) × (visibility class). Each factor is itself a product of the
cardinalities of the feature fields its residual keeps.

- **Theme never multiplies.** A theme is a palette, not a slot dimension:
  any number of themes gives the same 48 slots. Status does not multiply
  slots either; it multiplies palette columns.
- **What multiplies:**
  - a continuous field that survives into the residual, because it is
    compared with state or interpolated between tokens;
  - an id compared with state;
  - independent state keys, each splitting the classes (12 routes × 21
    district choices = 252 classes).

**Strategies, in the order to apply them:**

1. **Holes, decided by the compiler** (implemented). A subtree over the
   budget stays a per-feature attribute. Slots return to the demo's size
   (36–48). The cost is that the property is no longer palette-resolvable:
   - a shader evaluates the residual with the attribute, as `gpu-tiers`
     does today;
   - a cooked tile must bake that property in pixels and repaint it when
     the state it reads changes.

   The table reports the holed roles, so the compiler can choose per
   property.
2. **Factor visibility from colour** (counted, not drawn). Store two
   indices, a colour residual and a class, and the product becomes a sum:
   504 → 260 for two class dimensions. This costs a 16-bit pixel or two
   texture reads.
3. **Per-tile palettes** (counted). Only the slots present in a tile need
   entries. This helps when slots are local (ids: 50,024 → at most 4,133
   per tile), and not when they are spread (districts: 504 → 436).
4. **16-bit indices** where the target allows them (the web), keeping
   CLUT8 only for devices that need it.

**Speculation:** a compile-time bound from Schema types (literal unions
have a known cardinality) could decide most holes without looking at data.
`route` is a plain `String` in the demo's schema, so it would still need
counting where tiles are made.

## Question 3: the wins

### Cooked tiles: theme switch and route filter

**Measured**, from the cost table above.

- **Palette work.** A palette consumer pays 0.01–0.07 ms per change for 9
  tiles, against 5–45 ms to re-render them in JS. A theme switch for A or E
  is palette-only. A route filter for E adds the patch: 4–18% of drawn
  pixels.
- **On PocketJS's core.** The toy measured the per-change cost there: 19
  operations and 0.4 ms for the 6 tiles on screen, because the palette
  travels with each `PSM_T8` texture (`docs/pocketjs.md`).

**Speculation:** E would need a second, sparse texture per tile, or a CPU
patch before upload. `TILESET` has no slot for either.

### The shader: palette updates against today's uniforms

**Measured**: `node slots/gpu-run.ts`. Headless Chromium, SwiftShader,
50k stops, z13, 1024 × 768, non-instanced (four vertices a feature, as
`gpu-tiers`' runs use). Drawn pixels were checked to be non-zero before
any timing was kept.

| | `gpu-tiers` | slot shader |
|---|---|---|
| per-feature attributes | `a_pos`, `a_load`, `a_mode`, `a_route` (f32) | `a_pos`, `a_slot` (u16), `a_h0` = 0.5 + clamp(load) (f32) |
| vertex bytes per feature | 80 | **56** (−30%) |
| vertex shader | 1,925 chars, the whole expression tree | 1,452 chars, 4 texel fetches + the radius curve |
| theme switch | 5 `uniform4fv`, 80 B | 1 `texImage2D`, 3,840 B |
| route filter | 1 uniform, 4 B | 1 `texSubImage2D` of the `visible` column, 384 B |
| status (select one stop) | 1 texel, 1 B | 1 texel, 1 B |
| frame time | 6.1 ms | 5.9 ms |
| update + next frame (theme / route / status) | 6.1 / 8.1 / 8.2 ms | 6.5 / 8.4 / 8.6 ms |

- **The slots remove the colour and visibility attributes.** `mode` and
  `route` become the slot. `load` stays, as the radius' hole. The radius
  reads zoom and a continuous field, so it is geometry, not palette.
- **Updates get bigger.** A theme or route update uploads more bytes than
  today's uniforms (3.8 KB against 80 B), in the same single call. Neither
  matters at this size.
- **Frame and update times are equal** within SwiftShader's noise. They
  say nothing about a hardware GPU.

**Speculation:** the attribute saving grows with styles whose colours read
several feature fields: every field the colour reads collapses into one
u16. It shrinks to nothing for a layer whose only feature-dependent
property is a size. The slot shader is also how theme and state would
cross into PocketJS idea 8 (a mesh whose triangles carry a slot), if that
path is ever built.

### Pick tiles and the cooked plane

**Measured**: z14, 50k stops, the 9 tiles, `results.json` → `pick`.

| Tile (mean, gzip) | KB |
|---|---|
| pick tile: route lines + stop dots, depth 4; reproduces `bench-pick-tiles.json` (39.7 KB, 3,732 entries) | **39.6** (3,731 entries) |
| draw-only stack plane (D/C, depth 8) | 27.4 |
| A, the holey cooked plane | 17.5 |
| unified: one stack plane of elements; each entry carries the feature id (for picking) and the slot (for drawing) | **66.1** |
| pick + draw-only stack plane, separately | 67.0 |

- **One shared plane saves 1.3%, so it is not worth it.** Pick tiles need
  per-feature identity. That gives 3,731 distinct stacks per tile at 50k,
  where drawing collapses features into slots. The slot plane cannot answer
  "which feature", and the feature plane carries far more than drawing
  needs.
- **Picking stays correct on the unified plane.** It agrees with the pick
  tile at 99.97% of the 680,297 pixels with a hit (236 differ). The pick
  tile truncates 289 pixels at depth 4; the unified plane truncates 1 at
  depth 8.

**What can be shared:** the slot table and its visibility classes.

**Speculation:** a cooked tile could serve picking on a target that keeps
the vector tiles anyway. The tile would give the topmost visible slot at
the pointer, and a geometry test among that slot's features would give the
id. That was not built.

## Recommendation

**Measured facts first:**
- The slot table is a small analysis on top of `Split`'s cut.
- The demo style fits in 48 slots.
- Cooked tiles can be exact under state with E (CLUT8) or D (16-bit).
- The same table drives pick classes and a shader that draws the same
  pixels.

**Then, where to productize it** (judgement):

1. **Productize the slot table as a compiler analysis** in
   `packages/style`, next to `Split`. It needs `slots(style, data?)`
   returning rows, classes, holes and counts, plus a line in the cost
   report: "N slots, K classes, holes: …".

   It is cheap, and it is the input every palette consumer needs. Its
   budget check is what tells a target whether a layer can be cooked.
   Coordinate with the delegate adding the GPU target and budgets in
   `packages/style`: the hole/budget logic belongs next to their budget
   work.
2. **Use E for a cooked-tile target** (a `clut8` encoding for
   `TileBackend`, PocketJS idea 2) if a handheld or other CLUT target is
   pursued. Use D in 16-bit for a web raster target. Keep status out of
   tiles, as live overlays (PocketJS idea 4).
3. **Treat slots on the GPU as an option of the shader target**, not a
   replacement: one u16 per feature where the colours read several fields,
   and a palette texture. Keep `gpu-tiers`' compiled expressions for holed
   properties and for sizes.
4. **Do not merge pick tiles with cooked tiles.** Share the table and the
   classes; keep the planes separate.

## Commands and files

```sh
cd experiments
node slots/run.ts        # questions 1–3 for tiles + explosion → slots/results.json (≈ 30 s)
node slots/gpu-run.ts    # the shader comparison in headless Chromium → slots/results-gpu.json, slots/shot-gpu.png
```

Or `pnpm --filter experiments spike:slots` and `spike:slots:gpu`. From the
repo root, prefix with `nix develop -c`.

| File | What |
|---|---|
| `Slots.ts` | the slot table: residuals, budget and holes, CLUT, float palette texture, counts |
| `Planes.ts` | elements, the painter, schemes A–E, PackBits, the pick wire format for stacks |
| `variants.ts` | the explosion styles |
| `Shader.ts` | the slot shader and its renderer |
| `gpu/` | the comparison page |
| `run.ts`, `gpu-run.ts` | the runners |

## Limits

- **Rasterization is simplified.** Coverage is binary at pixel centres,
  colours are opaque, and lines have round caps and joins. With
  antialiasing or translucency, "the topmost visible entry" is no longer
  the whole answer, because a pixel blends what lies beneath.
  **Speculation:** the stack would need coverage per entry.
- **Only the states the demo has were checked:** one route, or none.
  Exactness of C/D/E does not depend on that, but `minimalGlobal` does.
- **Status is out of cooked tiles by design.** On the GPU it is a column
  per tag.
- **No PocketJS run.** The PocketJS core was not run with E or D. The toy's
  core check covers A only.
- **Times are this desktop's.** Node 24 and SwiftShader; GPU numbers
  compare the two shaders against each other, not against hardware.
