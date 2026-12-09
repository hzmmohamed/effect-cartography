# TypeGPU and stagemap

Research notes: what [TypeGPU](https://docs.swmansion.com/TypeGPU/) (Software
Mansion, MIT) offers stagemap's `gpu` target, tested with a spike in
`experiments/typegpu/` that compiles the demo's `stop-dots` layer through it,
on WebGPU and on WebGL2.

Each claim is marked **read** (taken from TypeGPU's code or bundled docs, with
the file), **measured** (a run in this repository, with the command) or
**speculation**.

## In short

- **One typed tree, two shader languages.** The layer's `Expr` trees compile to
  TypeGPU's function IR, and TypeGPU prints WGSL for WebGPU and GLSL ES 3.0 for
  WebGL2 from it. Both draw the same picture as the hand-written GLSL spike:
  at 5,000 stops the same 83 of 81,853 drawn pixels differ from MapLibre by
  more than 32/255, and at 50,000 the same 1,042 of 252,055.
- **`@typegpu/gl` does not put TypeGPU inside a MapLibre custom layer, but its
  GLSL generator does.** Its WebGL root has no vertex buffers, no instancing
  and needs its own canvas. Its generator works alone, so TypeGPU-written
  shaders run in MapLibre's own context with a 240-line renderer. That removes
  the overlay problem without WebGPU.
- **The price is a 78–112 KB (gzip) dependency and an undocumented seam.** The
  hand-written GLSL path is 4.5 KB. Feeding TypeGPU a tree built at run time
  goes through the build plugin's metadata contract, not a public API.
- **Real-GPU numbers are pending.** Everything below ran on SwiftShader, a
  software renderer. The runner for hazel is built and checked headlessly;
  see [Running it on hazel](#running-it-on-hazel).

## How to read the numbers

- TypeGPU is `typegpu` **0.12.12** with `@typegpu/gl` **0.12.11** and
  `unplugin-typegpu` **0.12.9**, from npm (published 2026-11-23 to 11-26).
- Headless Chromium 158 with **SwiftShader** for WebGL and for WebGPU. Times
  are software-renderer times. Pixel counts, pixel differences and value
  comparisons are exact; timings only show that nothing is broken.
- **WebGPU is now available headlessly here**, which `docs/ideas.md` reported
  it was not: `--enable-unsafe-webgpu` on top of the SwiftShader flags gives a
  fallback adapter (`google swiftshader`). Two limits, both **measured**:
  - presenting to a canvas destroys the device (`getCurrentTexture()` on a
    `webgpu` canvas context, in raw WebGPU with no TypeGPU involved), so the
    headless runs draw to a texture and read it back;
  - with `--enable-gpu` as well, `requestDevice()` fails once the page also has
    a WebGL context.
- Data: the demo's synthetic Cairo network, MapLibre GL JS 6.21, a 1200 × 800
  map. One run per figure.

## What TypeGPU is

All **read**, from `node_modules/typegpu` (`skills/typegpu/SKILL.md` and
`references/*.md`, which ship in the package and match the installed version)
and from the code named.

- **A schema is three things at once.** `d.struct({ pos: d.vec2f, load: d.f32 })`
  is the WGSL type, the CPU buffer layout (`d.sizeOf`, padding included) and a
  TypeScript type (`d.Infer`). Buffers, uniforms, vertex layouts and bind group
  layouts are all typed by schemas.
- **Shader functions are TypeScript.** A function marked `'use gpu'` is turned
  by the build plugin `unplugin-typegpu` (Vite, Rollup, Babel, Node hooks) into
  an IR called tinyest, stored beside the function in
  `globalThis.__TYPEGPU_META__`. TypeGPU walks that IR when a pipeline is
  first used and prints WGSL, checking types as it goes.
- **`tgpu.fn(argTypes, returnType)`** pins a signature. Its body is a
  `'use gpu'` function or a WGSL string template.
- **Resources bind themselves.** A shader that reads `layout.$.camera` gets the
  `@group/@binding` declaration, the struct declaration and the bind group
  entry without any of them being written by hand.
- **The code generator is replaceable.** `tgpu.resolve(items, { unstable_shaderGenerator })`
  takes a generator; `@typegpu/gl` provides one for GLSL ES 3.0
  (`glslGenerator.js`, 54 KB).
- **Operators need a TypeScript fork.** `a * b` on vectors type-checks only
  under `tsover`. Under plain `tsc`, as here, vector maths is written
  `std.mul(a, b)`.
- It is pre-1.0. `resolve` with a custom generator, `rawCodeSnippet` and the
  metadata format are marked unstable or internal.

## How each tier maps

**Measured**: this is what `experiments/typegpu` builds and draws.

| tier | WebGPU (`WebGpu.ts`) | WebGL2 (`Gl.ts`) | a change costs |
|---|---|---|---|
| static | a literal in the function | the same | recompile |
| zoom | `camera.zoom` in the `Camera` uniform struct | uniform `camera.zoom` | one uniform write per frame |
| `feature:<source>` | `array<Feature>` storage buffer, read by instance index | instanced vertex attributes | one upload |
| `status:<source>` | `array<u32>` storage buffer, one entry per feature | one texel per feature (`R8UI`) | 4 bytes / one texel |
| `state` | a field of the `Env` uniform struct | uniform `env.s_<key>` | one uniform write |
| theme token | a field of the `Env` uniform struct | uniform `env.t_<token>` | one uniform write |

`Feature` is the bridged struct (question 1). `Env` is a struct the compiler
builds from the state keys and tokens the layer reads; for `stop-dots`, five
colours and `s_selectedRoute`. The counts match the GLSL spike exactly:
10 constants, 1 zoom read, 4 attribute reads, 3 status reads, 2 state reads,
9 theme reads.

## Question 1: the schema bridge

**Verdict: yes, and it is the cleanest part.** `experiments/typegpu/Bridge.ts`,
170 lines.

```ts
const bridge = Bridge.make(stops, { fields: ["route", "mode"], derived: { load } })
// bridge.Feature : d.WgslStruct<{ pos: Vec2f; route: U32; mode: U32; load: F32 }>
```

- **The mapping** (**measured**, `type-tests.ts` under `pnpm check`):
  `number` → `d.f32`; `string` and unions of string literals → `d.u32`
  dictionary codes, 0 for null; `boolean` → `d.u32`; a derivation → the GPU
  type of what it returns. The struct's TypeScript type is computed from the
  source's property type, so no field is named twice.
- **What becomes a compile error:**
  - a field the Schema doesn't have (`fields: ["routeId"]`), which is where a
    rename lands;
  - a derivation of another source;
  - `feature.riders` inside a `'use gpu'` function when `riders` was not bridged;
  - a `Uint32Array` where the struct has an `f32` column.
- **The runtime side reads the same Schema.** It walks the Schema AST
  (`Number`, `String`, `Literal`, `Union`), fixes the codes of literal unions
  before any data is seen (`mode`: bus 1, metro 2, microbus 3) and refuses a
  field whose Schema has no GPU form.
- **Columns in, struct layout out.** `common.writeSoA(buffer, { pos, route, mode, load })`
  scatters one typed array per field into the struct's layout, padding
  included (24 bytes a feature here). The bridge never computes an offset.

Limits:

- **The fields are picked by hand.** `Layer` does not carry the set of fields
  it reads in its type, so "this layer reads `route`, which the bridge lacks"
  is a run-time error from the compiler (a clear one), not a type error.
  Fixing that means threading the field set through `Layer`'s type
  (**speculation**: a day, in `packages/style`).
- A derivation's output type is not on its node, so the bridge assumes a
  number. `Derivation.named` has an output Schema that could be used.
- Free strings (`route`) get codes as data arrives; codes are per bridge, so
  two processes must share the dictionary to share buffers.

## Question 2: `Expr` → TypeGPU

**Verdict: works, and better than strings in three specific ways, through a
seam that is not a public API.** `experiments/typegpu/Tgsl.ts`, 285 lines
against `Glsl.ts`'s 247.

### The decision

Three ways to give TypeGPU a function:

| way | fits a run-time `Expr` tree? | output |
|---|---|---|
| `'use gpu'` TypeScript | no: the plugin compiles source text at build time | WGSL and GLSL |
| WGSL template in `tgpu.fn` | yes, by concatenating WGSL | WGSL only; the GLSL generator cannot translate a string |
| the IR itself (tinyest), registered as the plugin would | yes | WGSL and GLSL |

A plain interpreter called from a `'use gpu'` function was tried first and is
refused (**measured**: "Function 'interp' is not marked with the 'use gpu'
directive").

The spike uses **the IR**. `Tgsl.ts` turns each `Expr` node into a tinyest node
and registers the result exactly as `unplugin-typegpu` does
(`globalThis.__TYPEGPU_META__.set(fn, { v: 1, ast, externals })`), then wraps it
in `tgpu.fn([Feature, d.u32], Styled)`. The hand-written parts (where a quad's
corners go, how a fragment is shaded) are ordinary `'use gpu'` TypeScript in
`Circle.ts`, shared by both renderers.

### What it buys over `Glsl.ts`

All **measured**.

- **Leaves are values, not names.** `Glsl.ts` writes `"u_t_accent"` into a
  string and separately emits `uniform vec4 u_t_accent;` and a
  `getUniformLocation` call; the three must agree. Here the leaf is
  `env.$.t_accent`, a reference to a field of a typed struct, and TypeGPU
  emits the declaration and the binding.
- **The tree is type-checked while code is generated.** A `vec4f` returned
  where the signature says `f32`, `select` with a colour on one side and a
  number on the other, and a field the struct doesn't have are each a
  `ResolutionError` naming the function. `Glsl.ts` finds these when a driver
  rejects the shader.
- **Two targets from one tree.** `generated/stop-dots.wgsl` (3.4 KB) and
  `generated/stop-dots.vert.glsl` (3.2 KB) come from the same `style` function.
  `Glsl.ts` would need a second back end.
- **The same function runs in a compute pass** (question 4) with no extra
  compiler work.

What TypeGPU generates for the layer, unedited:

```wgsl
fn style_stop_dots(feature: Feature_stops, status_1: u32) -> Styled {
  let t0 = camera.zoom;
  let t1 = feature.mode;
  let t2 = select(select(env.t_accent, env.t_accent, (status_1 == 5u)), select(select(select(env.t_muted, env.t_ink, (t1 == 1u)), env.t_accent, (t1 == 2u)), env.t_warning, (feature.load > 1f)), (status_1 == 4u));
  …
}
```

### What it costs

- **Readability of the compiler is about equal; of the output, equal.** A
  nested array (`[T.binary, x, ">=", f32(z)]`) is no easier to read than a
  template string. The generated WGSL and the generated GLSL are both as
  readable as `Glsl.ts`'s output.
- **The seam is internal.** tinyest is a published package with typed nodes,
  and the metadata format is versioned (`v: 1` and `v: 2` are both accepted by
  `shared/normalizeMetadata.js`), but TypeGPU's types call the global
  "@internal". A minor release may change it. It is 15 lines of `Tgsl.ts`.
- **Correctness: equal, and now checkable.** Same tier counts as `Glsl.ts`.
  The compute pass compares all features against `Evaluate`: colours and
  stroke width identical, radius within 4.8e-7, no visibility mismatch
  (5,000 and 50,000 stops). This is the "property test that reads values
  back" that `docs/ideas.md` asked for, for free.
- **Three things TypeGPU did not accept as first written:**
  - a ternary whose branches are uniform fields is refused ("references
    cannot be assigned"); `std.select` is accepted;
  - numeric literals are abstract integers unless wrapped (`d.f32(6)`);
  - `>>` on a `u32` is deprecated in favour of `>>>`.
- **Bundle size** (**measured**, minified ES build, `effect` and MapLibre
  external):

  | path | minified | gzip |
  |---|---|---|
  | hand-written (`Glsl.ts` + `Renderer.ts`) | 12.5 KB | 4.5 KB |
  | TypeGPU, WebGPU | 318 KB | 78 KB |
  | TypeGPU, WebGL2 (adds the GLSL generator) | 461 KB | 112 KB |

  The generator runs in the browser because the tree is built there. A style
  known at build time could be resolved to strings then and ship no TypeGPU at
  all (**speculation**; `tgpu.resolve` works in Node, as `dump.ts` shows).

## Question 3: rendering on WebGPU

**Verdict: it draws correctly; the overlay is the weak point, not WebGPU.**
`experiments/typegpu/WebGpu.ts`, 200 lines.

- **How it is wired.** A canvas lies over MapLibre's (`pointer-events: none`).
  A MapLibre custom layer that draws nothing takes
  `defaultProjectionData.mainMatrix` in its `render` hook and draws the WebGPU
  frame there, so both canvases are drawn in the same task from the same
  camera.
- **Clip space differs.** MapLibre's matrix gives OpenGL clip space (z from −w
  to w); WebGPU clips z to 0…w. The vertex function remaps z. Without it the
  layer would be clipped away (**read**: `references/pipelines.md`; the remap
  is in the measured path).
- **No "attribute 0" trap.** Features are pulled from a storage buffer by
  instance index, so there are no vertex attributes at all.
- **Measured (SwiftShader, to a texture):** at 5,000 stops, 104,567 pixels
  drawn, and the composite differs from MapLibre's picture in the same 83
  pixels (by more than 32/255) as the hand-written GLSL does. At 50,000 stops
  all three shaders differ from MapLibre in the same 1,042 of 252,055 drawn
  pixels (0.41%), all on circle edges.
- **Software timings say nothing about speed.** At 50,000 stops a filter takes
  432 ms on SwiftShader's WebGPU and 342 ms on its instanced WebGL, against
  16.7 ms for the non-instanced GLSL: SwiftShader runs instanced draws one
  instance at a time (`docs/ideas.md`), and both TypeGPU paths are instanced.

Drawbacks of the overlay:

| drawback | status |
|---|---|
| **Draw order.** The overlay is above everything MapLibre draws, labels included. The demo's `stop-labels` would sit under the dots. A layer cannot be placed between two MapLibre layers. | certain, by construction |
| **Sync lag.** Same task and same camera, so the two pictures are computed for the same frame. Whether the browser presents both canvases on the same vsync was not measured, and cannot be from JavaScript. | **speculation**: usually the same frame; not guaranteed during heavy frames |
| **`devicePixelRatio`.** The overlay's backing store must follow MapLibre's canvas, which is CSS size × pixel ratio, capped by MapLibre's `maxCanvasSize`. The spike copies `width`/`height` every frame and passes the ratio to the shader. hazel's 1.25 is the case to watch. | handled; check on hazel |
| **Screenshots and export.** `map.getCanvas().toDataURL()` and `preserveDrawingBuffer` miss the overlay. | certain |
| **Two contexts.** Twice the swap chain memory; a lost WebGPU device is a second failure to handle. | certain |
| **Availability.** No WebGPU means no layer, unless the WebGL2 path is the fallback. Chrome on Linux has gated WebGPU behind flags for long periods; the hazel run reports what Chrome 157 does. | to be measured on hazel |

Ways round the draw order, none tried (**speculation**): draw WebGPU to a
texture and copy it into MapLibre's context each frame (a GPU-to-GPU copy in
Chrome, a read-back elsewhere); or a second MapLibre map on top for labels.
Question 5 makes both unnecessary.

## Question 4: a compute pass, placed by a `Layer`

**Verdict: correct and trivial to add; it solves a problem the shader target
already removed.** `experiments/typegpu/Compute.ts`, 208 lines.

- **The cost moved:** evaluating the layer's style for every feature, which is
  63% of MapLibre's worker time on a state change. The kernel is seven lines
  and calls the same generated `style(feature, status)`:

  ```ts
  output.$.styled[i] = style(scene.$.features[i], scene.$.status[i])
  ```

- **Placement is an Effect `Layer`,** like `TileService` and `PickService`:
  `StyleEvaluator.gpu` (WebGPU compute, fails with a typed `EvaluateError`
  where there is no adapter), `StyleEvaluator.js` (`Evaluate.node` per feature)
  and `StyleEvaluator.auto` (`gpu.pipe(Layer.catch(() => js))`). Both return
  the same bytes: `Styled` rows, 48 bytes each, in the struct's own layout.
- **Measured (SwiftShader, so the "GPU" is this CPU):**

  | features | JavaScript (`Evaluate`) | compute: dispatch + read back | agreement |
  |---|---|---|---|
  | 5,000 | 5.6–20 ms | 2.6 ms (2.3 + 0.3), first run 32 ms | radius within 4.8e-7, all else identical |
  | 50,000 | 72–88 ms | 5.6 ms (2.4 + 3.2), first run 30 ms | the same |

  The first run includes shader compilation. So the kernel is about 13× the
  interpreter at 50,000 features even with no GPU: SwiftShader compiles it to
  machine code and runs it on several cores, while `Evaluate` walks a tree per
  feature per property. Part of that gap is `Evaluate` being unoptimised, not
  the GPU being fast. hazel's run records the real-GPU figure.

How to read it:

- With the shader target, the vertex stage already evaluates the style per
  feature per frame, and a state change is one uniform. Nothing is left to
  move.
- A compute pass earns its place only when the values are needed **off** the
  draw: handing MapLibre pre-styled data, exact pick radii, a legend, or as
  the test oracle used above.
- Grid clustering and picking were not built. Picking costs 0.13 ms a move
  (`docs/ideas.md`); clustering is where a compute pass could matter, and
  where it would need sorting or atomics, which is a week, not a day
  (**speculation**).

## Question 5: `@typegpu/gl`

**Verdict: the root cannot do it; the generator can, and it is the most useful
result here.** `experiments/typegpu/Gl.ts`, 238 lines. The npm name is
`@typegpu/gl` (there is no `typegpu-gl` package; that is the repository
directory).

What the WebGL root (`initWithGL`, `initWithGLFallback`) cannot do, all
**read** from `tgpuRootWebGL.js` and `initWithGL.js`:

- `createBuffer`, `createMutable`, `createReadonly`, `createBindGroup`,
  `createComputePipeline`, `createCommandEncoder`: all throw
  `WebGLFallbackUnsupportedError`. No vertex buffers and no storage.
- `draw(vertexCount, instanceCount)` ignores `instanceCount` and calls
  `gl.drawArrays(gl.TRIANGLES, …)`.
- It refuses an `HTMLCanvasElement` context ("must be created with an
  OffscreenCanvas") and blits its own canvas through `bitmaprenderer`, so it
  cannot share MapLibre's context.
- `root.with(slot, value)` returns the root unchanged.
- Uniforms: scalars, vectors and matrices only.

It is a fallback for full-screen and procedural shaders.

What works (**measured**): the generator alone.

```ts
const options = dualGlOptions()
const vertexGlsl = tgpu.resolve([pipeline], options.vertex)
const fragmentGlsl = tgpu.resolve([pipeline], options.fragment)
```

- `pipeline` is created on a device-less root and only ever resolved, which is
  what `@typegpu/gl` does internally.
- The result is GLSL ES 3.0 with `layout(location=N) in` attributes in the
  order the vertex function declares them, struct uniforms, and
  `texelFetch` for `textureLoad`.
- `Gl.ts` links it in MapLibre's context and draws it as a custom layer, with
  attribute names and locations read from the generated code. The per-vertex
  `corner` attribute is declared first, so it lands at location 0: the Mesa
  lesson holds by construction, and `Gl.ts` asserts it.
- **Pixels:** 102,233 drawn at 5,000 stops, the same count as the hand-written
  GLSL, and the same difference from MapLibre (24,953 pixels differ at all,
  83 by more than 32/255). The two shaders are the same picture.

Rough edges found (**measured**, `@typegpu/gl` 0.12.11):

- `Feature()` (a zero-valued struct) is emitted as `Feature_stops()`, which
  GLSL ES rejects ("constructor does not have any arguments"). Worked round by
  starting from a captured zero value.
- A texture gets an extra `uniform bool <name>_flipY` that the caller must
  know to leave false.
- The fragment stage only resolves as part of a pipeline, after the vertex
  stage ("Unknown varying" otherwise).
- It pins `typegpu` to an exact version as a peer.

## Question 6: React Native (read only)

Nothing here ran on a device.

**Read** (`references/react.md`, npm metadata):

- `react-native-wgpu` 0.5.17 is a shim that re-exports `react-native-webgpu`
  (peer: React Native ≥ 0.81). It installs `navigator.gpu`, backed by Dawn.
- `@typegpu/react` 0.12.4 has one import for web and React Native: `useRoot`,
  `useFrame`, `useConfigureContext`, and `<Canvas>` from `react-native-webgpu`
  in place of `<canvas>`.
- A frame must end with `ctx.present()`.
- `unplugin-typegpu/babel` goes in the Babel config. Not supported in Expo Go;
  it needs a development build.
- With `react-native-worklets`, `useFrame` runs on the UI thread. Then the
  device is used from two threads and needs Dawn's
  `implicit-device-synchronization` feature, or iOS aborts.

What it would take (**speculation**):

1. `Bridge.ts`, `Tgsl.ts`, `Circle.ts` and `WebGpu.ts` use no DOM except the
   canvas handed in. They should run unchanged, with `ctx.present()` added
   after the draw. A day, plus the Babel setup.
2. **The camera is the hard part.** A custom layer's render hook does not
   exist in `maplibre-react-native` (`packages/maplibre-native/README.md`:
   v11 has almost no imperative style API). The matrix would have to be
   rebuilt from camera events (centre, zoom, bearing, pitch) that cross the
   bridge asynchronously, so the overlay trails the map by at least a frame
   during a gesture. On the web the hook makes this exact; on native it cannot
   be without native code.
3. So the honest native plan is a `<Canvas>` over a `MapView`, correct at rest
   and late while moving, or a native MapLibre custom layer (`CustomLayerHost`
   on Android, `MLNCustomStyleLayer` on iOS) that hands a Metal or Vulkan
   target to Dawn. The second is a native module, weeks not days.
4. The WebGL2 path (question 5) does not exist on native: MapLibre Native
   draws with Metal or Vulkan, not WebGL.

## Running it on hazel

On the development machine, from the repository root:

```sh
nix develop -c node experiments/typegpu/serve-remote.ts          # port 5174; --port N to change
```

WebGPU needs a secure context, and a plain-http tailnet name is not one. On
hazel, tunnel the port and open the page on `localhost`:

```sh
ssh -L 5174:localhost:5174 <development machine>
# then open http://localhost:5174/typegpu/remote.html and click Run
```

(Or start Chrome with
`--unsafely-treat-insecure-origin-as-secure=http://<development machine>:5174`.)
Without either, the page says `navigator.gpu is missing: this page is not a
secure context` and still runs the WebGL modes.

The page:

- reports `navigator.gpu`, the adapter (vendor, architecture, fallback or not)
  and `devicePixelRatio` before anything runs;
- runs five modes at 50,000 and 200,000 stops: `maplibre`, `glsl`,
  `glsl-instanced` (the re-run of the attribute-0 fix that `docs/ideas.md`
  lists as pending), `typegpu-gl`, `typegpu-webgpu`;
- checks drawn pixels for each mode after `load` and marks a mode that drew
  nothing as void;
- adds `frameCost` for the two TypeGPU modes (30 frames, each timed until the
  GPU has finished it, so below the 16.7 ms floor) and `evaluate` (compute
  against JavaScript);
- falls back to drawing WebGPU into a texture if the overlay canvas fails or
  draws nothing (`typegpu-webgpu-texture`), so a presentation problem is told
  apart from WebGPU not working;
- writes `experiments/typegpu/results-hazel.json`.

**Measured:** `node typegpu/check-remote.ts` drives the same page headlessly in
its quick mode (5,000 stops) in 30 s; all five modes start and draw pixels,
and the results file arrives. With `--canvas` the overlay path fails here, as
expected of software WebGPU, and the fallback draws 104,567 pixels.

**Not verified anywhere yet:** WebGPU presenting to the overlay canvas. No
headless run can do it, so hazel's is the first.

## Verdict and recommendation

**Keep the hand-written GLSL target as the plan for `packages/`. Do not take
TypeGPU as a dependency of the library yet. Take two things from it.**

1. **Take the schema bridge idea now, without TypeGPU.** Deriving the
   attribute layout from the Effect Schema, with literal unions as fixed codes
   and field names checked by `tsc`, is worth having in the WebGL `gpu` target
   whatever writes the shader. It needs a mapping type and a Schema walk, not
   a library.
2. **Take the compute comparison as a test.** Reading evaluated values back
   and comparing them with `Evaluate` over every feature is the parity test
   the `gpu` target lacks. On WebGL2 the same check works with transform
   feedback.

Why not TypeGPU itself, today:

- It replaces 247 lines of string building with 285 lines of IR building, and
  adds 78–112 KB gzip against 4.5 KB.
- The path that fits stagemap (an IR built at run time, GLSL out) uses an
  internal metadata format and an `unstable_` option of a pre-1.0 library.
- Its main gift, WebGPU, brings the overlay: the layer cannot sit under
  labels. For a map library that is a product limitation, not a detail.

When to look again (**speculation**):

- **If hazel shows WebGPU clearly ahead** of WebGL2 on `frameCost` at 200k, or
  a use for compute appears (clustering in the client), WebGPU becomes worth
  the overlay, and TypeGPU is the best way found here to write for it.
- **If React Native becomes a target for the `gpu` layers.** WGSL through
  `react-native-wgpu` is the only shader path that reaches both web and
  native, and TypeGPU's one-tree-two-languages result means the web could keep
  WebGL2 while native takes WebGPU.
- **If stagemap grows a build step** for styles known ahead of time, TypeGPU
  could generate the shaders at build time and ship none of itself.

## Not done

- No run on a real GPU: every timing here is software.
- Lines and fills. Only the circle layer, as in the GLSL spike.
- Clustering and picking on compute.
- The overlay's presentation lag: not measurable from JavaScript.
- The texture-copy route around the draw order.
- React Native: nothing ran.

## Reproducing

From `experiments/`, inside the dev shell (`nix develop -c …`):

```sh
pnpm typegpu:dump                     # WGSL and GLSL for the layer → typegpu/generated/
node typegpu/run.ts                   # headless check: pixels, timings, compute agreement → typegpu/results.json
node typegpu/run.ts --n 50000 --out results-50k.json
node typegpu/check-remote.ts          # the hazel runner, headless, quick mode → typegpu/results-quick.json
node typegpu/serve-remote.ts          # serve it to a real GPU → typegpu/results-hazel.json
pnpm check                            # includes typegpu/type-tests.ts
```
