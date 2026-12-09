/**
 * One gpu layer's WebGL2 objects: a program, one buffer per column, a status
 * texture. It needs only a context and a mercator→clip matrix, so it runs in
 * a MapLibre custom layer (`Host.ts`) or anywhere else with WebGL2.
 *
 * After `upload`, nothing is per feature: a frame sets a handful of uniforms
 * (zoom, state, theme) and makes one draw call; a status change writes one
 * texel.
 */
import type { Columns } from "./Columns.ts"
import { geometryAttributes, type Shaders, STATUS_WIDTH } from "./Glsl.ts"

/**
 * Whether a context is a software renderer (SwiftShader, llvmpipe), where an
 * instanced draw runs one instance at a time: `"auto"` instancing turns
 * itself off there.
 */
export const isSoftware = (gl: WebGL2RenderingContext): boolean => {
  const ext = gl.getExtension("WEBGL_debug_renderer_info")
  const name = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER))
  return /swiftshader|llvmpipe|softpipe|software/i.test(name)
}

export const resolveInstanced = (gl: WebGL2RenderingContext, option: boolean | "auto"): boolean =>
  option === "auto" ? !isSoftware(gl) : option

export interface Frame {
  /** MapLibre's `defaultProjectionData.mainMatrix`: mercator [0, 1] → clip. */
  readonly matrix: ArrayLike<number>
  readonly zoom: number
  /** CSS pixels. */
  readonly width: number
  readonly height: number
  readonly pixelRatio: number
}

export interface Renderer {
  /** The vertex shader it was built from: a restyle rebuilds the program only when this changes. */
  readonly vertex: string
  readonly instanced: boolean
  upload(columns: Columns, status: Uint8Array): void
  /** One feature's statuses (four channels). */
  writeStatus(feature: number, texel: Uint8Array): void
  draw(frame: Frame, state: Float32Array, theme: Float32Array): void
  dispose(): void
}

export interface Program {
  readonly kind: "circle" | "line"
  readonly shaders: Shaders
  readonly instanced: boolean
  readonly attributes: ReadonlyArray<{ readonly name: string; readonly size: number }>
  readonly state: number
  readonly theme: number
  readonly statuses: number
}

export const make = (gl: WebGL2RenderingContext, p: Program): Renderer => {
  const shader = (type: number, source: string) => {
    const s = gl.createShader(type)!
    gl.shaderSource(s, source)
    gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`${gl.getShaderInfoLog(s)}\n${source}`)
    return s
  }
  const program = gl.createProgram()!
  const vs = shader(gl.VERTEX_SHADER, p.shaders.vertex)
  const fs = shader(gl.FRAGMENT_SHADER, p.shaders.fragment)
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  // Attribute 0 is always per vertex: ANGLE on Mesa draws nothing when it is instanced.
  gl.bindAttribLocation(program, 0, p.instanced ? "a_corner" : p.kind === "circle" ? "a_pos" : "a_p0")
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(String(gl.getProgramInfoLog(program)))
  gl.deleteShader(vs)
  gl.deleteShader(fs)

  const u = (name: string) => gl.getUniformLocation(program, name)
  const loc = {
    matrix: u("u_matrix"),
    viewport: u("u_viewport"),
    zoom: u("u_zoom"),
    pixelRatio: u("u_pixelRatio"),
    status: u("u_status"),
    state: Array.from({ length: p.state }, (_, i) => u(`u_state${i}`)),
    theme: Array.from({ length: p.theme }, (_, i) => u(`u_theme${i}`))
  }

  const vao = gl.createVertexArray()!
  let buffers: Array<WebGLBuffer> = []
  const statusTexture = gl.createTexture()!
  let count = 0
  let origin: readonly [number, number] = [0, 0]
  const m = new Float32Array(16)

  const perVertex = (data: Float32Array, size: number) => {
    const out = new Float32Array(data.length * 4)
    for (let i = 0, n = data.length / size; i < n; i++) {
      for (let v = 0; v < 4; v++) for (let k = 0; k < size; k++) out[(i * 4 + v) * size + k] = data[i * size + k]!
    }
    return out
  }

  return {
    vertex: p.shaders.vertex,
    instanced: p.instanced,
    upload(columns, status) {
      for (const b of buffers) gl.deleteBuffer(b)
      buffers = []
      count = columns.count
      origin = columns.origin
      gl.bindVertexArray(vao)
      const bind = (name: string, data: Float32Array, size: number, divisor: number) => {
        const at = gl.getAttribLocation(program, name)
        if (at < 0) return // unused by this program
        const buffer = gl.createBuffer()!
        buffers.push(buffer)
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
        gl.enableVertexAttribArray(at)
        gl.vertexAttribPointer(at, size, gl.FLOAT, false, 0, 0)
        gl.vertexAttribDivisor(at, divisor)
      }
      if (p.instanced) bind("a_corner", new Float32Array([0, 1, 2, 3]), 1, 0)
      const names = [...geometryAttributes(p.kind), ...p.attributes.map((a) => [a.name, a.size] as const)]
      for (const [name, size] of names) {
        const column = columns.vertex.get(name)
        if (!column) continue
        bind(name, p.instanced ? column.data : perVertex(column.data, size), size, p.instanced ? 1 : 0)
      }
      if (!p.instanced) {
        const indices = new Uint32Array(count * 6)
        for (let i = 0; i < count; i++) {
          const v = i * 4
          indices[i * 6] = v
          indices[i * 6 + 1] = v + 1
          indices[i * 6 + 2] = v + 2
          indices[i * 6 + 3] = v + 1
          indices[i * 6 + 4] = v + 3
          indices[i * 6 + 5] = v + 2
        }
        const buffer = gl.createBuffer()!
        buffers.push(buffer)
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffer)
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)
      }
      gl.bindVertexArray(null)
      gl.bindBuffer(gl.ARRAY_BUFFER, null)
      if (p.statuses) {
        const rows = Math.max(1, Math.ceil(columns.features / STATUS_WIDTH))
        gl.bindTexture(gl.TEXTURE_2D, statusTexture)
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8UI, STATUS_WIDTH, rows, 0, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, status.subarray(0, STATUS_WIDTH * rows * 4))
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
        gl.bindTexture(gl.TEXTURE_2D, null)
      }
    },
    writeStatus(feature, texel) {
      if (!p.statuses) return
      gl.bindTexture(gl.TEXTURE_2D, statusTexture)
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
      gl.texSubImage2D(gl.TEXTURE_2D, 0, feature % STATUS_WIDTH, Math.floor(feature / STATUS_WIDTH), 1, 1, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, texel)
      gl.bindTexture(gl.TEXTURE_2D, null)
    },
    draw(frame, state, theme) {
      if (count === 0) return
      gl.useProgram(program)
      // matrix × translate(origin), in doubles before it becomes float32
      const a = frame.matrix
      for (let i = 0; i < 12; i++) m[i] = a[i]!
      for (let r = 0; r < 4; r++) m[12 + r] = a[r]! * origin[0] + a[4 + r]! * origin[1] + a[12 + r]!
      gl.uniformMatrix4fv(loc.matrix, false, m)
      gl.uniform2f(loc.viewport, frame.width, frame.height)
      gl.uniform1f(loc.zoom, frame.zoom)
      gl.uniform1f(loc.pixelRatio, frame.pixelRatio)
      for (let i = 0; i < loc.state.length; i++) gl.uniform1f(loc.state[i]!, state[i]!)
      for (let i = 0; i < loc.theme.length; i++) gl.uniform4fv(loc.theme[i]!, theme.subarray(i * 4, i * 4 + 4))
      if (p.statuses) {
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, statusTexture)
        gl.uniform1i(loc.status, 0)
      }
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.disable(gl.DEPTH_TEST)
      gl.disable(gl.STENCIL_TEST)
      gl.disable(gl.CULL_FACE)
      gl.bindVertexArray(vao)
      if (p.instanced) gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count)
      else gl.drawElements(gl.TRIANGLES, count * 6, gl.UNSIGNED_INT, 0)
      gl.bindVertexArray(null)
      if (p.statuses) gl.bindTexture(gl.TEXTURE_2D, null)
    },
    dispose() {
      for (const b of buffers) gl.deleteBuffer(b)
      gl.deleteTexture(statusTexture)
      gl.deleteVertexArray(vao)
      gl.deleteProgram(program)
    }
  }
}
