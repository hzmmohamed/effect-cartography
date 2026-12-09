/**
 * Question 5: the same TypeGPU functions on WebGL2, inside a MapLibre custom layer.
 *
 * `@typegpu/gl` has two parts. Its root (`initWithGL`) cannot draw this layer:
 * no vertex buffers, no instancing, `gl.drawArrays(TRIANGLES)` only, and it
 * wants its own OffscreenCanvas. Its GLSL generator can be used alone
 * (`dualGlOptions()` passed to `tgpu.resolve`), and that is what this file
 * does: TypeGPU writes the GLSL ES 3.0, and a small WebGL2 renderer (the one
 * from gpu-tiers, with the names taken from the generated code) draws it in
 * MapLibre's own context. No overlay canvas, so draw order with labels is
 * MapLibre's.
 *
 * WebGL2 has no storage buffers, so two tiers bind differently from WebGpu.ts:
 * features are instanced vertex attributes, and status is one texel each.
 */
import type { Theme } from "@stagemap/style"
import { dualGlOptions } from "@typegpu/gl"
import { d, std, tgpu } from "typegpu"
import * as Color from "../../packages/style/src/internal/color.ts"
import type { Bridge } from "./Bridge.ts"
import * as Circle from "./Circle.ts"
import { Camera, type Compiled } from "./Tgsl.ts"

type Palette = Theme.Palette

const STATUS_BITS = 10
const STATUS_WIDTH = 1 << STATUS_BITS

export interface GlAttribute {
  readonly name: string
  readonly location: number
  readonly type: string
  /** key in the bridge's columns (`pos`, a field), or `corner` */
  readonly column: string
}

export const shaders = (compiled: Compiled, bridge: Bridge<string, any, any>) => {
  const layout = tgpu.bindGroupLayout({
    camera: { uniform: Camera },
    env: { uniform: compiled.Env },
    status: { texture: d.texture2d(d.u32) }
  })
  const camera = { get $() { return layout.$.camera } }
  const env = { get $() { return layout.$.env } }
  const style = compiled.style({ camera, env })
  const circle = Circle.make(camera)
  const Feature = bridge.Feature as any
  const types = Feature.propTypes as Record<string, (value: unknown) => unknown>
  const fields = Object.keys(types)
  const zero = Object.fromEntries(fields.map((f) => [f, (types[f] as any).type === "vec2f" ? d.vec2f() : 0]))
  const vertex = tgpu.vertexFn({
    in: {
      // first, so it gets location 0: some drivers draw nothing when attribute 0 is instanced
      corner: d.f32,
      instance: d.builtin.instanceIndex,
      ...(Feature.propTypes as Record<string, d.F32>)
    },
    out: { position: d.builtin.position, ...Circle.Varyings }
  })((input) => {
    "use gpu"
    // Starts from a captured zero value, which TypeGPU inlines as a full constructor call:
    // `Feature()` comes out of @typegpu/gl 0.12.11 as `Feature_stops()`, which GLSL ES rejects.
    const feature = Feature(zero)
    // one assignment per struct field, unrolled while the shader is generated; the schema call copies the value
    for (const key of tgpu.unroll(fields)) {
      feature[key] = types[key]!((input as any)[key])
    }
    const texel = d.vec2i(d.i32(input.instance & (STATUS_WIDTH - 1)), d.i32(input.instance >>> STATUS_BITS))
    const status = std.textureLoad(layout.$.status, texel, 0).x
    const styled = style(feature, status)
    const corner = Circle.cornerOf(d.u32(input.corner))
    return {
      position: circle.place(feature.pos, styled, corner),
      color: styled.color,
      stroke: styled.stroke,
      radius: styled.radius,
      strokeWidth: styled.strokeWidth,
      extrude: corner
    }
  })
  const options = dualGlOptions()
  // the vertex stage first: the fragment stage reuses what it decided about the varyings
  const header = "#version 300 es\nprecision highp float;\nprecision highp int;\nprecision highp usampler2D;\n"
  // A pipeline that is only ever resolved, never created: the root needs no device (what @typegpu/gl does itself).
  const pipeline = tgpu.initFromDevice({ device: {} as GPUDevice }).createRenderPipeline({
    vertex,
    fragment: circle.fragment,
    targets: { format: "rgba8unorm" },
    primitive: { topology: "triangle-strip" }
  })
  const vertexGlsl = header + tgpu.resolve([pipeline], options.vertex)
  const fragmentGlsl = header + tgpu.resolve([pipeline], options.fragment)
  const attributes: Array<GlAttribute> = [...vertexGlsl.matchAll(/layout\(location=(\d+)\) in (\w+) (\w+);/g)].map((m) => {
    const name = m[3]!
    const column = ["corner", ...fields].find((f) => name === `_in_${f}`)
    if (!column) throw new Error(`generated attribute "${name}" matches no struct field`)
    return { name, location: Number(m[1]), type: m[2]!, column }
  })
  const sampler = /uniform (?:highp )?usampler2D (\w+);/.exec(vertexGlsl)?.[1]
  return { vertex: vertexGlsl, fragment: fragmentGlsl, attributes, sampler }
}

export interface Renderer {
  load(columns: ReturnType<Bridge<string, any, any>["toColumns"]>): void
  setState(key: string, value: unknown): void
  setStatus(id: string, statusName: string, tag: string): void
  setTheme(palette: Palette): void
  draw(matrix: ArrayLike<number>, zoom: number, width: number, height: number, pixelRatio: number): void
  readonly glsl: { readonly vertex: string; readonly fragment: string }
  dispose(): void
}

export const make = (gl: WebGL2RenderingContext, compiled: Compiled, bridge: Bridge<string, any, any>, palette: Palette): Renderer => {
  const generated = shaders(compiled, bridge)
  const shader = (type: number, source: string) => {
    const s = gl.createShader(type)!
    gl.shaderSource(s, source)
    gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`generated GLSL did not compile: ${gl.getShaderInfoLog(s)}`)
    return s
  }
  const program = gl.createProgram()!
  gl.attachShader(program, shader(gl.VERTEX_SHADER, generated.vertex))
  gl.attachShader(program, shader(gl.FRAGMENT_SHADER, generated.fragment))
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(String(gl.getProgramInfoLog(program)))
  const corner = generated.attributes.find((a) => a.column === "corner")
  if (corner?.location !== 0) throw new Error("the per-vertex corner attribute must be at location 0")
  const u = (name: string) => gl.getUniformLocation(program, name)

  const vao = gl.createVertexArray()!
  const buffers: Array<WebGLBuffer> = []
  const statusTexture = gl.createTexture()!
  let count = 0
  let origin: readonly [number, number] = [0, 0]
  let index = new Map<string, number>()
  let state: Record<string, unknown> = {}
  let theme = palette
  let envDirty = true
  const one = new Uint8Array(1)

  const writeEnv = () => {
    for (const token of compiled.tokens) {
      const [r, g, b, a] = Color.parse(theme[token])
      gl.uniform4f(u(`env.t_${token}`), r / 255, g / 255, b / 255, a)
    }
    for (const s of compiled.state) {
      const v = s.key in state ? state[s.key] : s.initial
      if (s.kind === "enum") gl.uniform1ui(u(`env.${s.field}`), compiled.code(v))
      else gl.uniform1f(u(`env.${s.field}`), Number(v))
    }
  }

  return {
    glsl: { vertex: generated.vertex, fragment: generated.fragment },
    load(columns) {
      count = columns.count
      origin = columns.origin
      index = new Map(columns.ids.map((id, i) => [id, i]))
      gl.bindVertexArray(vao)
      for (const a of generated.attributes) {
        const buffer = gl.createBuffer()!
        buffers.push(buffer)
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
        gl.enableVertexAttribArray(a.location)
        if (a.column === "corner") {
          gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 1, 2, 3]), gl.STATIC_DRAW)
          gl.vertexAttribPointer(a.location, 1, gl.FLOAT, false, 0, 0)
          gl.vertexAttribDivisor(a.location, 0)
          continue
        }
        const data = (columns.data as Record<string, Float32Array | Uint32Array>)[a.column]!
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
        if (data instanceof Uint32Array) gl.vertexAttribIPointer(a.location, 1, gl.UNSIGNED_INT, 0, 0)
        else gl.vertexAttribPointer(a.location, a.type === "vec2" ? 2 : 1, gl.FLOAT, false, 0, 0)
        gl.vertexAttribDivisor(a.location, 1)
      }
      gl.bindVertexArray(null)
      gl.bindBuffer(gl.ARRAY_BUFFER, null)
      const rows = Math.max(1, Math.ceil(count / STATUS_WIDTH))
      const initial = compiled.status[0] ? compiled.code(compiled.status[0].initial) : 0
      gl.bindTexture(gl.TEXTURE_2D, statusTexture)
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, STATUS_WIDTH, rows, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, new Uint8Array(STATUS_WIDTH * rows).fill(initial))
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.bindTexture(gl.TEXTURE_2D, null)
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
      if (i === undefined) return
      one[0] = compiled.code(tag)
      gl.bindTexture(gl.TEXTURE_2D, statusTexture)
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
      gl.texSubImage2D(gl.TEXTURE_2D, 0, i % STATUS_WIDTH, Math.floor(i / STATUS_WIDTH), 1, 1, gl.RED_INTEGER, gl.UNSIGNED_BYTE, one)
      gl.bindTexture(gl.TEXTURE_2D, null)
    },
    draw(matrix, zoom, width, height, pixelRatio) {
      if (count === 0) return
      gl.useProgram(program)
      if (envDirty) {
        writeEnv()
        envDirty = false
      }
      const m = new Float32Array(16)
      for (let i = 0; i < 16; i++) m[i] = matrix[i]!
      for (let r = 0; r < 4; r++) m[12 + r] = matrix[r]! * origin[0] + matrix[4 + r]! * origin[1] + matrix[12 + r]!
      gl.uniformMatrix4fv(u("camera.matrix"), false, m)
      gl.uniform2f(u("camera.viewport"), width, height)
      gl.uniform1f(u("camera.zoom"), zoom)
      gl.uniform1f(u("camera.pixelRatio"), pixelRatio)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, statusTexture)
      if (generated.sampler) gl.uniform1i(u(generated.sampler), 0)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.disable(gl.DEPTH_TEST)
      gl.disable(gl.STENCIL_TEST)
      gl.bindVertexArray(vao)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count)
      gl.bindVertexArray(null)
    },
    dispose() {
      for (const b of buffers) gl.deleteBuffer(b)
      gl.deleteTexture(statusTexture)
      gl.deleteVertexArray(vao)
      gl.deleteProgram(program)
    }
  }
}
