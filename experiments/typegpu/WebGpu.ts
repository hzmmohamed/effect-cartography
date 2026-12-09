/**
 * Question 3: the layer on WebGPU, through TypeGPU.
 *
 * One bind group holds every tier at its own rate:
 *
 *   camera    uniform   matrix, viewport, zoom, pixel ratio   written every frame
 *   env       uniform   state keys and theme tokens           written on change
 *   features  storage   array<Feature>, the bridged struct    written at load
 *   status    storage   array<u32>, one entry per feature     one entry per change
 *
 * Features are pulled from the storage buffer by instance index, not bound as
 * vertex attributes: the compute pass (Compute.ts) reads the same buffer, and
 * WebGPU has no "attribute 0 must not be instanced" trap to step around.
 */
import type { Theme } from "@stagemap/style"
import { common, d, std, tgpu, type TgpuRoot } from "typegpu"
import type { Bridge } from "./Bridge.ts"
import * as Circle from "./Circle.ts"
import { Camera, type Compiled } from "./Tgsl.ts"

type Palette = Theme.Palette

/** The bind group layout the render and compute pipelines share. */
export const sceneLayout = (compiled: Compiled, bridge: Bridge<string, any, any>) =>
  tgpu.bindGroupLayout({
    camera: { uniform: Camera },
    env: { uniform: compiled.Env },
    features: { storage: d.arrayOf(bridge.Feature as d.WgslStruct<{ pos: d.Vec2f }>), access: "readonly" },
    status: { storage: d.arrayOf(d.u32), access: "readonly" }
  })

export const shaders = (compiled: Compiled, bridge: Bridge<string, any, any>) => {
  const scene = sceneLayout(compiled, bridge)
  const camera = { get $() { return scene.$.camera } }
  const env = { get $() { return scene.$.env } }
  const style = compiled.style({ camera, env })
  const circle = Circle.make(camera)
  const vertex = tgpu.vertexFn({
    in: { vertex: d.builtin.vertexIndex, instance: d.builtin.instanceIndex },
    out: { position: d.builtin.position, ...Circle.Varyings }
  })((input) => {
    "use gpu"
    const feature = scene.$.features[input.instance]!
    const styled = style(feature, scene.$.status[input.instance]!)
    const corner = Circle.cornerOf(input.vertex)
    const p = circle.place(feature.pos, styled, corner)
    return {
      // MapLibre's matrix gives OpenGL clip space (z in [-w, w]); WebGPU clips z to [0, w]
      position: d.vec4f(p.xy, (p.z + p.w) * 0.5, p.w),
      color: styled.color,
      stroke: styled.stroke,
      radius: styled.radius,
      strokeWidth: styled.strokeWidth,
      extrude: corner
    }
  })
  return { scene, style, vertex, fragment: circle.fragment }
}

export interface Renderer {
  load(columns: ReturnType<Bridge<string, any, any>["toColumns"]>): void
  setState(key: string, value: unknown): void
  setStatus(id: string, statusName: string, tag: string): void
  setTheme(palette: Palette): void
  /** `matrix`: mercator [0,1] → clip, as MapLibre gives it. Returns once the frame is submitted. */
  draw(matrix: ArrayLike<number>, zoom: number, width: number, height: number, pixelRatio: number): void
  /** Resolves when the GPU has finished everything submitted so far. */
  flushed(): Promise<void>
  /** Texture target only: the last frame as premultiplied RGBA, top row first. */
  readPixels(): Promise<{ readonly width: number; readonly height: number; readonly data: Uint8ClampedArray }>
  readonly wgsl: string
  dispose(): void
}

/**
 * Where frames go. A canvas is the overlay. A texture is for machines whose WebGPU cannot present
 * (headless Chromium on SwiftShader destroys the device at `getCurrentTexture()`): same pipeline,
 * read back with `readPixels`.
 */
export type Target =
  | { readonly canvas: HTMLCanvasElement | OffscreenCanvas }
  | { readonly texture: { readonly width: number; readonly height: number } }

export const make = (
  root: TgpuRoot,
  target: Target,
  compiled: Compiled,
  bridge: Bridge<string, any, any>,
  palette: Palette
): Renderer => {
  const { scene, vertex, fragment } = shaders(compiled, bridge)
  const device = root.device
  const context = "canvas" in target ? root.configureContext({ canvas: target.canvas, alphaMode: "premultiplied" }) : undefined
  let texture: GPUTexture | undefined
  const size = "texture" in target ? { ...target.texture } : { width: 0, height: 0 }
  const view = () => {
    if (context) return context
    if (!texture || texture.width !== size.width || texture.height !== size.height) {
      texture?.destroy()
      texture = device.createTexture({ size: [size.width, size.height], format: "rgba8unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    }
    return texture.createView()
  }
  const premultiplied = { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" } as const
  const pipeline = root.createRenderPipeline({
    vertex,
    fragment,
    targets: { ...(context ? {} : { format: "rgba8unorm" as const }), blend: { color: premultiplied, alpha: premultiplied } },
    primitive: { topology: "triangle-strip" }
  })
  const camera = root.createBuffer(Camera).$usage("uniform")
  const env = root.createBuffer(compiled.Env).$usage("uniform")
  let state: Record<string, unknown> = {}
  let theme = palette
  let envDirty = true
  let count = 0
  let origin: readonly [number, number] = [0, 0]
  let index = new Map<string, number>()
  let features: any
  let status: any
  let bound: any

  return {
    wgsl: tgpu.resolve([pipeline]),
    load(columns) {
      features?.destroy()
      status?.destroy()
      count = columns.count
      origin = columns.origin
      index = new Map(columns.ids.map((id, i) => [id, i]))
      const n = Math.max(1, count)
      features = root.createBuffer(d.arrayOf(bridge.Feature, n)).$usage("storage")
      // columns in, struct layout out: TypeGPU knows the offsets and padding
      if (count) common.writeSoA(features, columns.data as any)
      const initial = compiled.status[0] ? compiled.code(compiled.status[0].initial) : 0
      status = root.createBuffer(d.arrayOf(d.u32, n), new Uint32Array(n).fill(initial) as any).$usage("storage")
      bound = root.createBindGroup(scene, { camera, env, features, status })
    },
    setState(key, value) {
      state = { ...state, [key]: value }
      envDirty = true
    },
    setTheme(p) {
      theme = p
      envDirty = true
    },
    setStatus(id, _statusName, tag) {
      const i = index.get(id)
      if (i !== undefined) status.patch({ [i]: compiled.code(tag) })
    },
    draw(matrix, zoom, width, height, pixelRatio) {
      if (!bound) return
      if (envDirty) {
        env.write(compiled.envValue(theme, state) as any)
        envDirty = false
      }
      // matrix × translate(origin), in doubles before it becomes float32
      const m = Array.from({ length: 16 }, (_, i) => matrix[i]!)
      for (let r = 0; r < 4; r++) m[12 + r] = matrix[r]! * origin[0] + matrix[4 + r]! * origin[1] + matrix[12 + r]!
      camera.write({
        matrix: d.mat4x4f(...(m as [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number])),
        viewport: d.vec2f(width, height),
        zoom,
        pixelRatio
      })
      if (!context) {
        // the texture follows the map canvas, in device pixels
        size.width = Math.round(width * pixelRatio)
        size.height = Math.round(height * pixelRatio)
      }
      pipeline.with(bound).withColorAttachment({ view: view() as any, clearValue: [0, 0, 0, 0] }).draw(4, count)
    },
    flushed: () => device.queue.onSubmittedWorkDone(),
    async readPixels() {
      if (!texture) throw new Error("readPixels needs a texture target that has been drawn to")
      const { width, height } = texture
      const bytesPerRow = Math.ceil((width * 4) / 256) * 256
      const buffer = device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      const encoder = device.createCommandEncoder()
      encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [width, height])
      device.queue.submit([encoder.finish()])
      await buffer.mapAsync(GPUMapMode.READ)
      const padded = new Uint8Array(buffer.getMappedRange())
      const data = new Uint8ClampedArray(width * height * 4)
      for (let y = 0; y < height; y++) data.set(padded.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4)
      buffer.unmap()
      buffer.destroy()
      return { width, height, data }
    },
    dispose() {
      features?.destroy()
      status?.destroy()
      camera.destroy()
      env.destroy()
      texture?.destroy()
    }
  }
}

/** `std` is referenced so the bundler keeps the import the `'use gpu'` transform needs. */
export const _std = std
