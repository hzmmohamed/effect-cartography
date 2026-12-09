/**
 * Question 4: one measured cost on a GPU compute pass.
 *
 * The cost: evaluating the layer's style for every feature (the expression
 * interpreter is 63% of MapLibre's worker time on a state change). The compute
 * kernel calls the same generated `style(feature, status)` the vertex shader
 * calls, once per feature, and writes `Styled` rows to a storage buffer that
 * is read back.
 *
 * Where it runs is an Effect `Layer`, like `TileService` and `PickService`:
 *
 *   StyleEvaluator.gpu    a WebGPU compute pass through TypeGPU
 *   StyleEvaluator.js     `Evaluate.node` per feature and property (works anywhere)
 *   StyleEvaluator.auto   gpu, falling back to js when there is no adapter
 *
 * Both give the same bytes: `Styled` rows in the struct's own layout.
 */
import { Evaluate, type Layer as L, type Theme } from "@stagemap/style"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { common, d, tgpu, type TgpuRoot } from "typegpu"
import * as Color from "../../packages/style/src/internal/color.ts"
import type { Bridge } from "./Bridge.ts"
import { Camera, type Compiled, Styled } from "./Tgsl.ts"
import { sceneLayout } from "./WebGpu.ts"

type Palette = Theme.Palette

export const kernel = (compiled: Compiled, bridge: Bridge<string, any, any>) => {
  const scene = sceneLayout(compiled, bridge)
  const output = tgpu.bindGroupLayout({ styled: { storage: d.arrayOf(Styled), access: "mutable" } })
  const style = compiled.style({ camera: { get $() { return scene.$.camera } }, env: { get $() { return scene.$.env } } })
  const kernel = tgpu.computeFn({ workgroupSize: [64], in: { gid: d.builtin.globalInvocationId } })(({ gid }) => {
    "use gpu"
    const i = gid.x
    if (i >= output.$.styled.length) {
      return
    }
    output.$.styled[i] = style(scene.$.features[i]!, scene.$.status[i]!)
  })
  return { scene, output, kernel }
}

export class EvaluateError extends Data.TaggedError("EvaluateError")<{ readonly reason: string; readonly cause?: unknown }> {}

export interface Env {
  readonly zoom: number
  readonly state: Readonly<Record<string, unknown>>
  readonly palette: Palette
}

type Row = { readonly geometry: { readonly coordinates: readonly [number, number] }; readonly properties: any }

/** Bytes per `Styled` row, padding included (48). */
export const STRIDE = d.sizeOf(Styled)

export interface Loaded {
  readonly count: number
  /** `Styled` rows for every feature, `STRIDE` bytes each. Status is every feature's initial tag. */
  readonly evaluate: (env: Env) => Effect.Effect<{ readonly rows: ArrayBuffer; readonly ms: Readonly<Record<string, number>> }, EvaluateError>
  readonly dispose: () => void
}

export interface Program {
  readonly layer: L.Layer
  readonly compiled: Compiled
  readonly bridge: Bridge<string, any, any>
}

export class StyleEvaluator extends Context.Service<StyleEvaluator, {
  readonly placement: "gpu" | "js"
  readonly detail: string
  /** Hand the features over once; evaluate as often as state, theme or zoom change. */
  readonly load: (program: Program, features: ReadonlyArray<Row>) => Effect.Effect<Loaded, EvaluateError>
}>()("stagemap/experiments/StyleEvaluator") {}

/** The fallback: the library's own interpreter, written into the same layout. */
const loadJs = ({ layer, compiled }: Program, features: ReadonlyArray<Row>): Loaded => ({
  count: features.length,
  dispose: () => {},
  evaluate: (env) =>
    Effect.sync(() => {
      const t0 = performance.now()
      const rows = new ArrayBuffer(features.length * STRIDE)
      const f32 = new Float32Array(rows)
      const u32 = new Uint32Array(rows)
      const status = Object.fromEntries(compiled.status.map((s) => [s.name, s.initial]))
      const colors = new Map<string, readonly [number, number, number, number]>()
      const rgba = (c: string) => {
        let v = colors.get(c)
        if (!v) colors.set(c, v = Color.parse(c))
        return v
      }
      const paint = (name: string, e: Evaluate.Env, fallback: unknown) => (layer.paint[name] === undefined ? fallback : Evaluate.node(layer.paint[name]!, e))
      for (let i = 0; i < features.length; i++) {
        const e: Evaluate.Env = { zoom: env.zoom, properties: features[i]!.properties, state: env.state, status, palette: env.palette }
        const at = (i * STRIDE) / 4
        const color = (name: string, opacityName: string, offset: number) => {
          const [r, g, b, a] = rgba(String(paint(name, e, "#000000")))
          const k = a * Number(paint(opacityName, e, 1))
          f32[at + offset] = (r / 255) * k
          f32[at + offset + 1] = (g / 255) * k
          f32[at + offset + 2] = (b / 255) * k
          f32[at + offset + 3] = k
        }
        color("circle-color", "circle-opacity", 0)
        color("circle-stroke-color", "circle-stroke-opacity", 4)
        f32[at + 8] = Number(paint("circle-radius", e, 5))
        f32[at + 9] = Number(paint("circle-stroke-width", e, 0))
        const visible = (layer.visibleWhen === undefined || Boolean(Evaluate.node(layer.visibleWhen, e))) &&
          (layer.filter === undefined || Boolean(Evaluate.node(layer.filter, e)))
        u32[at + 10] = visible ? 1 : 0
      }
      return { rows, ms: { evaluate: performance.now() - t0 } }
    })
})

export const js: Layer.Layer<StyleEvaluator> = Layer.succeed(StyleEvaluator)({
  placement: "js",
  detail: "Evaluate.node on this thread",
  load: (program, features) => Effect.sync(() => loadJs(program, features))
})

const loadGpu = (root: TgpuRoot, { compiled, bridge }: Program, features: ReadonlyArray<Row>): Loaded => {
  const { scene, output, kernel: compute } = kernel(compiled, bridge)
  const pipeline = root.createComputePipeline({ compute })
  const columns = bridge.toColumns(features)
  const n = Math.max(1, columns.count)
  const camera = root.createBuffer(Camera).$usage("uniform")
  const env = root.createBuffer(compiled.Env).$usage("uniform")
  const featureBuffer = root.createBuffer(d.arrayOf(bridge.Feature, n)).$usage("storage")
  if (columns.count) common.writeSoA(featureBuffer as any, columns.data as any)
  const initial = compiled.status[0] ? compiled.code(compiled.status[0].initial) : 0
  const status = root.createBuffer(d.arrayOf(d.u32, n), new Uint32Array(n).fill(initial) as any).$usage("storage")
  const styled = root.createBuffer(d.arrayOf(Styled, n)).$usage("storage")
  const sceneGroup = root.createBindGroup(scene, { camera, env, features: featureBuffer as any, status })
  const outputGroup = root.createBindGroup(output, { styled })
  const device = root.device
  const staging = device.createBuffer({ size: n * STRIDE, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
  return {
    count: columns.count,
    dispose: () => {
      for (const b of [camera, env, featureBuffer, status, styled]) b.destroy()
      staging.destroy()
    },
    evaluate: (e) =>
      Effect.tryPromise({
        try: async () => {
          const t0 = performance.now()
          env.write(compiled.envValue(e.palette, e.state) as any)
          camera.write({ matrix: d.mat4x4f(), viewport: d.vec2f(1, 1), zoom: e.zoom, pixelRatio: 1 })
          pipeline.with(sceneGroup).with(outputGroup).dispatchWorkgroups(Math.ceil(n / 64))
          await device.queue.onSubmittedWorkDone()
          const t1 = performance.now()
          const encoder = device.createCommandEncoder()
          encoder.copyBufferToBuffer(root.unwrap(styled), 0, staging, 0, n * STRIDE)
          device.queue.submit([encoder.finish()])
          await staging.mapAsync(GPUMapMode.READ)
          const rows = staging.getMappedRange().slice(0, columns.count * STRIDE)
          staging.unmap()
          const t2 = performance.now()
          return { rows, ms: { evaluate: t2 - t0, dispatch: t1 - t0, readback: t2 - t1 } }
        },
        catch: (cause) => new EvaluateError({ reason: "the compute pass failed", cause })
      })
  }
}

/** A WebGPU compute pass. Fails to build, with a typed error, where there is no adapter. */
export const gpu: Layer.Layer<StyleEvaluator, EvaluateError> = Layer.effect(StyleEvaluator)(Effect.gen(function*() {
  const root = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => tgpu.init(),
      catch: (cause) => new EvaluateError({ reason: "no WebGPU adapter", cause })
    }),
    (r) => Effect.sync(() => r.destroy())
  )
  return {
    placement: "gpu" as const,
    detail: "WebGPU compute pass (TypeGPU)",
    load: (program: Program, features: ReadonlyArray<Row>) =>
      Effect.try({
        try: () => loadGpu(root, program, features),
        catch: (cause) => new EvaluateError({ reason: "building the compute pipeline failed", cause })
      })
  }
}))

/** The GPU where there is one, the interpreter elsewhere: the caller's code doesn't change. */
export const auto: Layer.Layer<StyleEvaluator> = gpu.pipe(Layer.catch(() => js))

/** Largest difference between two results, per column: the check that the compiler and `Evaluate` agree. */
export const compare = (a: ArrayBuffer, b: ArrayBuffer) => {
  const [fa, fb, ua, ub] = [new Float32Array(a), new Float32Array(b), new Uint32Array(a), new Uint32Array(b)]
  const out = { color: 0, stroke: 0, radius: 0, strokeWidth: 0, visibleMismatches: 0, rows: a.byteLength / STRIDE }
  const words = STRIDE / 4
  for (let i = 0; i < out.rows; i++) {
    const at = i * words
    for (let k = 0; k < 4; k++) out.color = Math.max(out.color, Math.abs(fa[at + k]! - fb[at + k]!))
    for (let k = 4; k < 8; k++) out.stroke = Math.max(out.stroke, Math.abs(fa[at + k]! - fb[at + k]!))
    out.radius = Math.max(out.radius, Math.abs(fa[at + 8]! - fb[at + 8]!))
    out.strokeWidth = Math.max(out.strokeWidth, Math.abs(fa[at + 9]! - fb[at + 9]!))
    if (ua[at + 10] !== ub[at + 10]) out.visibleMismatches++
  }
  return out
}
