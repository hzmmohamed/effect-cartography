# COGP: Cloud-Optimized GeoParquet as a data source

A spike of [Cloud-Optimized GeoParquet](https://github.com/Kanahiro/cloud-optimized-geoparquet)
(COGP, MIT; reader `@cogp/reader` 2.1.4, CLI `cogp` 2.2.2) as a stagemap backend.
The question was where the style compiler can drive what bytes are fetched and
decoded. Everything below was measured on one machine (Node 24, headless
Chromium 158 with SwiftShader, loopback), unless it is under **Speculation**.

**Verdict.**

- Keep COGP as an optional backend: `@stagemap/tiles/cogp`, a separate entry,
  because the reader is 223 KB (109 KB gzip). Don't make it first-class for
  styled data that can be baked: PMTiles is 6–60× smaller cold and as fast.
- It replaces FlatGeobuf as "one static file of features, every tier": 1.1–5.4×
  fewer bytes cold, 1.8× faster at 50k z12 (but slower at z14), a typed schema from the footer, and
  baked style columns side by side.
- What the compiler should drive is general, not COGP-specific. Each comes with
  its condition:
  - **Columns per zoom**: −72% bytes on a realistically wide file.
  - **Level of detail**: only where a layer opts in to thinning, and never under
    aggregates.
  - **Filters**: only when the producer sorts or indexes by the filtered column.
  - **Pre-styled columns** per style version.
  - **Bulk evaluation** of the feature tier over columns.

## How COGP works (verified in its code)

- **The spec (`SPEC.md`)** is GeoParquet plus `geo.lod`:
  - `levels[]` gives `{ row_group_end, resolution }`, coarse to fine.
  - A level means *all* row groups from 0 through `row_group_end`: the prefixes
    are cumulative.
  - Row groups never straddle a level boundary.
  - `resolution` is in CRS units and is only a display hint.
  - Optional `overviews` give a quantized `quantized_geoarrow` geometry column
    per level, for lines and polygons.
- **The writer (`cogp-rs/src/convert.rs`):**
  - It thins points on a grid per level (`--point-thinning-factor 4`).
  - Lines and polygons enter a level once their bbox diagonal reaches 4×
    the resolution.
  - Within a level it sorts by Sort-Tile-Recursive packing.
  - Row groups hold up to 262,144 rows and pages up to 1,024 rows.
  - ZSTD level 9, no dictionaries.
  - Statistics:
    - per row group (`EnabledStatistics::Chunk`) for every attribute;
    - per page (`EnabledStatistics::Page`, so Page Indexes) **only for the
      bbox covering leaves**;
    - none for the WKB geometry.
  - It adds a `bbox` covering struct (4 float64) when the input has none.
- **The reader (`@cogp/reader` `src/reader.ts`, `read()`):**
  1. `candidateRowGroups`: the level prefix, pruned by each row group's bbox
     statistics.
  2. `planRun`: Page Index pruning on the bbox columns
     (`PageIndexCache.plan`). Then `refineBboxPlan` **reads the covering values
     of every candidate page** to select rows.
  3. `readColumnChunks`: only the selected pages of the projected columns
     (hyparquet's `parquetRead` with page ranges and the offset index).
  - Runs of up to 50,000 rows are coalesced.
  - Concurrent ranges are merged (`coalescingAsyncBuffer`), and there is a
    32 MiB range cache.
  - Every fetch is `cache: "no-store"` (`src/http-buffer.ts`), so the
    browser's HTTP cache is bypassed by design.
  - There is **no attribute filter option**.
  - `selectLevel(res)` (`src/level.ts`) picks the finest level whose resolution
    is ≥ the target.
- **Output helpers:**
  - `toMvt` writes every property as a **display string**
    (`formatPropertyValue` in `src/mvt.ts`). `riders / capacity` on such a tile
    divides strings, so stagemap cuts tiles with its own `Tiler` instead.
  - `toGeoArrow` writes Arrow IPC.
  - `toGeoJSON` builds objects.
- **`@cogp/maplibre`** reads each tile at `selectLevel` of the tile's
  resolution (with a cos(latitude) factor) and with overviews. It always thins.

## What was built

| file | what |
|---|---|
| `packages/tiles/src/backends/Cogp.ts` | `Cogp.make`: a `TileBackend<Tier>` (storage `"cogp"`, MVT). Range-reads the file, then cuts with `Tiler` like FlatGeobuf. `access(request, info)` chooses columns, filter, level and renames per request. `readFiltered` adds predicate pushdown through a per-request view of the reader (`Object.create`) that overrides `candidateRowGroups` and `pageIndexCache.plan`. These are private in reader 2.1.x, and the code checks for them. |
| `…/CogpAccess.ts` | the style → access plan: columns per zoom, `filter`, `lod` / `thinnable`, `baked` columns, `bakedPlans` |
| `…/Predicate.ts` | feature-only `filter`/`visibleWhen` → a predicate (`lower`), plus `mayMatch` (min/max), `toQuery` (hyparquet filter), `test` (exact) |
| `…/CogpSchema.ts` | Parquet schema → Effect Schema, `Source`, and TypeScript (`codegen`) |
| `…/CogpGpu.ts` | `CogpBatch` → `Gpu.Columns.Columns`, with `vectorise` evaluating feature-tier nodes over whole columns |
| `packages/tiles/src/cogp.ts` | the `@stagemap/tiles/cogp` entry |
| `apps/demo/scripts/gen-cogp.ts`, `cogp-tools.ts` | demo files: features → GeoParquet 1.1 (hyparquet-writer) → `cogp convert` → `cogp validate`. The CLI is `$COGP`, `cogp` on PATH, or the pinned release binary (SHA-256 checked). Vite runs it on start when stale; if it fails, COGP falls back to the live server. |
| `apps/demo/src/backends/cogp*.ts`, `pages/backends.ts` | COGP on the Backends tab, loaded on first use, with a readout of the level, columns and rows each tile read |
| `apps/demo/scripts/browser-bench-cogp.ts`, `experiments/cogp/run-browser.sh` | the browser benchmark, including main-thread time from CDP |
| `experiments/cogp/` | `gen.ts` (file variants), `backends.ts` (Q1 bytes), `access.ts` (Q2–Q4, Q6), `gpu.ts` (Q5), `sample.ts` (Q8), `inspect.ts`, `fixture.ts`. Results are written to `out/*.json` (git-ignored, as for the other experiments). |

Files (demo, cogp 2.2.2 defaults), with the current style version's baked columns:

| | 10k | 50k |
|---|---|---|
| stops | 534 KB | 2,565 KB |
| routes | 43 KB | 43 KB |
| for comparison: PMTiles stops, pre-styled | 230 KB | 813 KB |
| for comparison: FlatGeobuf stops | 1.9 MB | 9.8 MB |

In the 50k stops file the `bbox` covering takes 1.35 MB, **more than half**: four
float64 per point, when a point's bbox is the point itself. The WKB geometry is
648 KB.

## Results

The viewport is always the Backends page's: 800×500 px at the Cairo centre,
12 tiles at z12 and z14. Bytes are exact (Resource Timing in the browser, a
counting `fetch` in Node). Times come from one run per row.

### Q1: COGP behind `TileService`

`Cogp.make` is a `TileBackend<Tier, "mvt">`, so it composes like the others:

- `withOutage`, `withRetry`, `withFallback(live)`, `withDedup`, `withCache`,
  `observe` all apply, through `pipeline.ts`;
- the smoke test loads it, and the cache serves its tiles warm;
- its cache version is `cogp:<plan hash>`.

On the page it reads every level: the demo style draws every stop, and its
clusters need every point (see Q4).

**Browser, cold.** Time to `idle`, bytes and requests, then main-thread time
from CDP `TaskDuration`. Benchmarks set `fadeDuration: 0`. Each case runs in
its own process, because the dev server stalled after several 50k loads in one
process, with or without COGP.

| stops · z | PMTiles | FlatGeobuf | **COGP** | live server |
|---|---|---|---|---|
| 10k · z12 | 126 ms · 40 KB · 16 req · 175 ms | 460 ms · 2.85 MB · 62 · 512 ms | **289 ms · 524 KB · 57 · 340 ms** | 76 ms · 11 KB · 12 · 138 ms |
| 10k · z14 | 100 ms · 72 KB · 16 · 210 ms | 176 ms · 533 KB · 51 · 289 ms | **290 ms · 465 KB · 72 · 389 ms** | 114 ms · 99 KB · 12 · 181 ms |
| 50k · z12 | 157 ms · 40 KB · 16 · 182 ms | 1,350 ms · 10.5 MB · 119 · 1,381 ms | **750 ms · 2.44 MB · 57 · 842 ms** | 57 ms · 12 KB · 12 · 151 ms |
| 50k · z14 | 187 ms · 201 KB · 16 · 171 ms | 454 ms · 1.92 MB · 75 · 557 ms | **499 ms · 1.52 MB · 135 · 583 ms** | 135 ms · 485 KB · 12 · 154 ms |

**Warm** (Cache API): every backend sends 0 bytes and reaches idle in 53–203 ms,
COGP in 75–80 ms, with 115–203 ms of main-thread time.

How to read it:

- **COGP fixes most of FlatGeobuf's cold cost, not all.** It sends 1.1–5.4×
  fewer bytes and is 1.6–1.8× faster at z12. At z14 it is slower (290 against
  176 ms, 499 against 454 ms), where it makes more requests (72–135 against
  51–75).
- **PMTiles and the live server stay far ahead**: 6–60× fewer bytes, 2–5× less
  time.
- **COGP's main-thread time is the decode plus the cut**, on the page's thread:
  340–842 ms against PMTiles' 171–210 ms.
- **At z12 COGP reads 2.4 MB of a 2.6 MB file.** The clusters need every point
  (Q4), and the bbox covering of every candidate page must be read to select
  rows.

**Node (`experiments/cogp/backends.ts`), same viewport, prestyled.** Exact bytes
and requests:

| | 10k z12 | 10k z14 | 50k z12 | 50k z14 |
|---|---|---|---|---|
| COGP, style (every level) | 524 KB · 57 | 465 KB · 72 | 2,436 KB · 57 | 1,524 KB · 135 |
| COGP, style, thinned (tile's level) | 187 KB · 22 | 410 KB · 49 (2,054 of 2,349 stops) | 265 KB · 29 | 729 KB · 80 (5,809 of 12,227 stops) |
| COGP, every column, every level | 554 KB · 27 | 515 KB · 60 | 2,586 KB · 27 | 1,704 KB · 151 |
| FlatGeobuf | 3,816 KB · 58 | 901 KB · 47 | 17,342 KB · 116 | 3,098 KB · 74 |
| PMTiles | 41 KB · 16 | 72 KB · 16 | 41 KB · 16 | 201 KB · 16 |

Projection splits ranges, so it can *add* requests (57 against 27 at z12)
while it saves bytes.

### Q2: column projection from the compiler

`CogpAccess.plan` works per zoom:

- it walks the layers drawn at that zoom (`minzoom`/`maxzoom`, 512-px tiles)
  and collects `Get` fields;
- it expands derivations to their `input` Schema's fields;
- it adds the id field, and cluster aggregates where the tile is clustered;
- in the prestyled tier it reads the baked columns instead of the raw fields
  they were made from.

`report.fields` is **not** the column list: it gives `load` (a derived name)
and leaves out `id`.

| zoom | prestyled tier reads | raw tier reads |
|---|---|---|
| ≤ 13 (clustered) | 2 baked + `capacity id riders route` | `capacity id mode riders route` |
| ≥ 14 | 2 baked + `id route` | `capacity id mode riders route` |

Bytes for the viewport, every level, 50k stops (`access.ts`):

| file | z12: style / every column | z14: style / every column |
|---|---|---|
| narrow (raw fields, `__load`, baked v1: 9 attribute columns) | 2,417 / 2,717 KB (−11%) | 1,504 / 1,784 KB (−16%) |
| wide (+24 unused columns, baked v2: 35 attribute columns) | 2,438 / 8,664 KB (**−72%**) | 1,526 / 5,679 KB (**−73%**) |

The saving grows with width, as expected. With projection the bytes barely
depend on the file's width: 2,417 against 2,438 KB. Unprojected requests grow
too: 412 against 135 at z14 on the wide file. The fixed part that projection
can't remove is geometry plus the bbox covering.

### Q3: predicate pushdown from typed filters

`Predicate.lower` handles these shapes, and `test/cogp.test.ts` covers each:

- **Pushes down:**
  - `eq`/`neq`/`gt`/`lt` of a stored field and a literal, on either side;
  - `isNull`;
  - `all`/`any`/`not` (negation pushed in);
  - a `match` on a field with literal boolean outputs (`in` / `not in`);
  - `state` *when its value is folded in* (`visibleWhen: eq(route, state)`
    with route R3 becomes `route == "R3"`).
- **Doesn't, and becomes "keep the row":**
  - anything reading zoom or status;
  - a derived field (`load`) unless the file stores it as a column
    (`stored: { load: "__load" }`);
  - string ops.
- **Not folded by default:** folding state means a state change refetches,
  which gives up stagemap's "state never re-tiles". So `CogpAccess` folds state
  only when given `state`.

Then `Cogp.readFiltered` skips row groups whose min/max can't match, and pages
too where the file has Page Indexes on that column.

**Measured (z14, 50k, raw tier, every level).** The centre viewport and a
viewport on route R3 away from the centre. Layouts: cogp's default row groups
(one per level), 4,096-row and 1,024-row row groups.

| filter | row groups skipped | bytes vs no pushdown | rows cut (of 12,739 at the centre) |
|---|---|---|---|
| `route == "R3"` (state folded) | 0 of 42 / 60 / 99 | ±0 | 966 |
| `mode == "metro"` | 0 | ±0 | 3,220 |
| `riders > 1500` | 0 | ±0 | 966 |
| `load > 1` (derived, not stored) | n/a: lowers to `true` | ±0 | 12,739 |
| `load > 1` (`__load` stored) | 0 | **+7%** (`__load` is read for the exact check) | 925 |
| `riders > 5000` (matches nothing) | **all** | 11–68 KB (the footer only) | 0 |

The outskirts viewport behaves the same: 0 skipped.

- **Why nothing is skipped.** COGP sorts each level by space (STR), so every
  row group and page mixes routes, modes and loads.
  - Numeric min/max ranges cover the predicate.
  - String ranges are ranges, not sets: `"bus"…"microbus"` contains `"metro"`.
  - Attributes get no Page Indexes at all.
  - Pruning only works when nothing matches (the test checks it skips every
    row group) or when the attribute follows space.
- **What the exact check after the read does save:** cutting time, not I/O.
  The tiler gets 13× fewer rows (12,739 → 966), which took 24–59 ms off the
  viewport in Node (`route == "R3"` folded against not folded, three layouts).
- **For pushdown to pay**, the producer has to co-design the layout with the
  filter:
  - sort or partition each level by the filtered column, which trades away
    spatial locality;
  - or add Page Indexes and bloom filters on it.
  - cogp offers neither today; Parquet allows both.

### Q4: the style picks the level of detail; thinning against clusters

`CogpAccess` has `lod: "tile" | "complete" | "auto"`:

- `auto` (the default) reads the tile's level only where **every** drawn layer
  is listed in `thinnable`. The demo lists none, so it reads every level.
- A cluster layer always forces every level.

Derived tier, 50k (`access.ts`). The last column is the points the tiles
represent (unclustered stops plus cluster counts):

| z | every level | tile's level | points represented: every level → tile's level |
|---|---|---|---|
| 10 | 2,263 KB · 108k rows read | 210 KB · 8.6k rows (level 1/7) | 59,830 → 4,781 (8%) |
| 12 | 2,263 KB · 85k rows | 228 KB · 6.9k rows (1/7) | 53,674 → 4,273 (8%) |
| 13 | 1,893 KB | 479 KB (2/7) | 21,882 → 4,295 (20%) |
| 14 (no clusters) | 1,483 KB · 11,645 stops drawn | 700 KB · **5,477 stops drawn** (3/7) | 47% of the stops |

Totals pass 50,000 because each tile clusters its buffered neighbourhood, as
with FlatGeobuf.

- **Thinning and clustering conflict.** A cluster built from a thinned level
  counts the sample, 8% of the points at z10–12. Its `count`, `riders` and
  `capacity` are then wrong by 12×. The error is also not uniform: grid
  thinning keeps one point per cell, so dense areas lose more, and scaling by
  N/N_level would be biased.
- **Thinning and "draw every stop" conflict** at any zoom: at z14 the tile's
  level draws 47% of the stops.
- **What follows for the compiler:**
  - The style has to opt in per layer (`thinnable`): "a sample is fine here",
    as for labels or POIs.
  - Aggregating layers must read complete data, and project to the aggregated
    fields: at z12 that is `capacity id riders route` plus baked.
  - A 10× byte saving at low zoom needs the aggregates precomputed by the
    producer: per-level cluster rows, or a count/sum per thinned survivor,
    which COGP doesn't define.
  - stagemap's own `Cluster` spec (radius, maxZoom, aggregates) is exactly what
    a producer would need to bake them.

### Q5: GeoArrow to the GPU target

`CogpGpu.columns` builds `Gpu.Columns.Columns` from a `CogpBatch`:

- attributes come from `vectorise` (one loop per operator over whole columns);
- positions come straight from the flat coordinate arrays.

It equals `Gpu.Columns.build` value for value on the demo's `stop-dots` layer:
3 attributes, including the colour-table index and a dictionary-encoded string
(unit test and `gpu.ts`).

Node, `stop-dots`, medians of 7 (`gpu.ts`):

| | 50k | 200k |
|---|---|---|
| decode the file's needed columns (warm; from memory, no network) | 68 ms | 264 ms |
| of which geometry / 3 numbers / 3 strings | 21 / 19 / 35 ms | 68 / 64 / 138 ms |
| first decode in a fresh process (JIT, codec init) | 620 ms | 2,430 ms |
| GeoJSON rows → `Columns.build` (today) | 12 ms | 60–92 ms (two runs) |
| batch → `toGeoJSON` → `Columns.build` | 27 ms | 116–126 ms |
| batch → `CogpGpu`, `load` derived per row | 17 ms | 70–73 ms |
| **batch → `CogpGpu`, `load` stored** | **13 ms** | **45–50 ms** |
| the same plus `rows` for picking | 24 ms | 69–123 ms |
| batch → `toGeoArrow` → `apache-arrow` `tableFromIPC` | 131 ms | 380 ms (15 MB of IPC) |
| uploaded vertex data (identical on every path) | 1.17 MB | 4.69 MB |

- **Yes, the feature tier evaluates in bulk over columns**, with identical
  results.
  - Once every input is a column, it is 25–45% faster than the per-feature
    closures. That needs a stored derivation; a named derivation's closure
    still runs per row.
  - The `rows` that picking reads cost about as much as the build itself.
- **The win is swamped by the decode.** Parquet decoding in JS (ZSTD, PLAIN
  strings, WKB) costs 5× the column build at 200k, and the first read in a
  process 40×.
  - "Network to GPU without row objects" holds only if the decode leaves the
    main thread (a worker) or gets faster (a WASM decoder).
  - The other delegate's worker column build is where this belongs.
- **`toGeoArrow` is not a fast path:** it serialises to IPC, about 3× the
  vertex data, and parsing it back costs more than everything else. Use the
  batch's typed arrays directly.
- **Upload:** the vertex arrays are byte-identical whichever path built them,
  so upload cost doesn't depend on the path. Upload wasn't re-measured here
  (SwiftShader).

### Q6: pre-styled values as columns, per style version

`gen-cogp.ts` runs the Split plan's baker per feature and stores each baked
property as `<property>__<tag>` (tag = the plan hash's first 8 digits). The
backend reads only its own version's columns and renames them back
(`access.rename`). `bakedPlans` turns the prestyled plan into keep-only, so the
tiler doesn't bake again. A client of another version finds no columns and is
refused (`MissingColumns`, not retryable), and the fallback serves, as with a
stale PMTiles archive (unit test).

The wide file carries two versions (v1 = the demo style; v2 = stops warn at 80%
load and grow up to load 2):

| | v1 reads | v2 reads |
|---|---|---|
| z12 | 2,438 KB | 2,320 KB |
| z14 | 1,526 KB | 1,527 KB |

- A version costs **182 KB of columns** in a 2.7 MB file (radius 152 KB as
  float64, colour 30 KB). It costs nothing to the other versions' reads.
- Re-baking PMTiles means **a new 813 KB archive** per version for 50k stops.
  `gen-backends` bakes all four archives and the FlatGeobuf files in about 1 s.
- Adding a COGP version means rewriting the whole file: `cogp convert` takes
  0.2–0.5 s for 50k, plus 0.2 s to write the GeoParquet input. The file then
  has a new identity, which invalidates every version's cached ranges.
- Versions accumulate in one file and need pruning. PMTiles versions are
  separate files.
- Baked values were float64; float32 or quantised would halve the radius
  column.

### Q7: typed sources from the file

`CogpSchema.fields` / `schemaOf` / `source` / `codegen` read the Parquet schema
in the footer:

- string-annotated `BYTE_ARRAY` → `String`;
- INT32/FLOAT/DOUBLE → `Number`;
- INT64 → `BigInt` (hyparquet decodes int64 as bigint, which `Expr` arithmetic
  won't take);
- BOOLEAN → `Boolean`;
- OPTIONAL → `NullOr`;
- groups (struct, list, map) → `Unknown`;
- geometry, overview and covering columns are left out.

Types are exact and nullability is declared, both better than TileJSON's prose
types. Literal unions (`"bus" | "metro"`) can't be recovered: footer statistics
give ranges, not sets.

`codegen` on the public `pois` file gives `id: Schema.NullOr(Schema.BigInt) //
INT64` and `tags: Schema.NullOr(Schema.Unknown) // group/MAP`.

### Q8: a real sample (`pois`, 2.26 GB, 126 row groups, 18 levels)

`sample.ts`: a stagemap circle layer on the generated `Source`, an 800×500
viewport on Tokyo (139.767, 35.681), over the public internet from this
machine.

| | bytes | requests | time | rows |
|---|---|---|---|---|
| open: footer (3 requests: HEAD, trailer, metadata) | 120 KB | 3 | 1.6–1.8 s | |
| z12, tile's level (12/18), 6 tiles | 1.92 MB | 143 | 4.0 s | 12,589 |
| z15, tile's level (15/18), 4 tiles | 1.39 MB | 118 | 4.0 s | 2,179 |
| z15, every level (18/18) | 1.71 MB | 149 | 3.5 s | 3,128 |
| z15, tile's level, every column (incl. `tags` map) | 2.10 MB | 125 | 2.9 s | |

- **The style reads only `id`**: projection saves 34% against every column.
- **About 600 bytes per row read.** The bbox covering of candidate pages and
  1,024-row page granularity dominate.
- **Time is round trips:** 118–149 requests, partly sequential (footer, then
  page plan, then data).
- **The first attempt** used the centre of row group 0's envelope (0°, 0°,
  ocean). It read 750 KB in 62 requests and found 0 rows: the bbox pages are
  read before the reader knows the area is empty.

## Where the compiler should drive data access

| lever | measured gain | condition | belongs in |
|---|---|---|---|
| columns per zoom (incl. derivation inputs, id, aggregates) | −11–16% narrow, −72% wide | none | the compiler's report, as a per-zoom read set (`report.fields` is not one yet) |
| baked columns per style version | a version costs one column set; reads unchanged | backend refuses unknown versions | Split + producer |
| level of detail | 10× fewer bytes at z10–12 | layer opts in (`thinnable`); aggregates complete or precomputed | a layer property in `Layer`, not a backend option |
| predicate pushdown | 0 here; all row groups skipped when nothing matches | the producer sorts/indexes by the filtered column; state folding is opt-in | `Predicate.lower` (done); the layout is the producer's |
| feature tier in bulk over columns | 25–45% faster column build | derivations stored as columns; decode moved off the main thread | the gpu target's column build |

## Speculation (not measured)

- **A point profile for COGP.**
  - Store x/y as the covering for points: no separate four-double bbox.
  - Or quantise the covering to float32 or int32 per level.
  - Either would roughly halve a point file and the planning reads. This is a
    spec change.
- **A producer that sorts each level by a declared filter column.**
  - Route-sorted pages, with Page Indexes on the column, would make
    `route == "R3"` skip most pages.
  - It would also cost spatial locality, which every other read pays for.
  - Worth one experiment with a hand-written writer (hyparquet-writer has
    per-column `columnIndex`).
- **Per-level aggregates.** Each thinned survivor could carry `count`/`sum`
  columns for the points it stands for. That would make Q4's 10× safe for
  clusters, and the `Cluster` spec already names the aggregates.
- **Fewer round trips.** The reader's plan → refine → read phases are
  sequential per run. A tile-pyramid prefetch, or reading the bbox covering
  for a level once per session, would cut the 50–150 requests per viewport.
- **A worker.** Moving `Cogp.make`'s read, decode and cut into a Worker removes
  the main-thread time measured in Q1. `@cogp/maplibre` already does this.

## Limits of this spike

- **Data.** Synthetic Cairo stops (points) and 12 routes. The lines and
  polygons, which carry overviews, are barely exercised: routes are read at
  their finest overview.
- **Timing.**
  - One run per browser row, on software WebGL.
  - Node timings vary 20–50% between runs on this machine; another delegate
    was running benchmarks at the same time.
  - Bytes are exact.
- **Not done:**
  - the producer-side sort for pushdown;
  - an aggregate-preserving thinning;
  - upload timing on a real GPU;
  - wiring `CogpGpu` into the GPU target's `setData`, which `Runtime.ts` owns
    (another delegate).
- **The pushdown hook is fragile.** It uses two non-public reader methods. Ask
  upstream for a `filter` / `rowGroups` option on `read()`.
- **Bundle.** `@cogp/reader` adds 223 KB (109 KB gzip) when loaded. The demo
  loads it on first use; its main chunk grows by 4 KB.
- **The dev-server stall.** The browser benchmark has to run one case per
  process: after several 50k loads, the Vite dev server stopped answering. It
  happened with or without COGP, and wasn't investigated.

## Reproduce

```sh
nix develop -c pnpm --filter demo gen:backends      # PMTiles + FlatGeobuf
nix develop -c pnpm --filter demo gen:cogp          # COGP (downloads cogp 2.2.2 once, 22 MB)
nix develop -c node experiments/cogp/gen.ts         # file variants (page size, row groups, wide, 200k)
nix develop -c node experiments/cogp/backends.ts    # Q1 bytes (Node)
nix develop -c experiments/cogp/run-browser.sh      # Q1 browser, one case per process
nix develop -c node experiments/cogp/access.ts      # Q2–Q4, Q6 (--only=q3,q4)
nix develop -c node experiments/cogp/gpu.ts         # Q5
nix develop -c node experiments/cogp/sample.ts pois 139.767,35.681   # Q8 (network, ~7 MB)
nix develop -c node experiments/cogp/fixture.ts     # the committed test fixtures
```
