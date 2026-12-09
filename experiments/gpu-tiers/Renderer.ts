/**
 * The other half of the spike: columns in, one instanced draw out. No tiles,
 * no buckets, no per-feature JavaScript after `load`. It only needs a WebGL2
 * context and a mercator→clip matrix, so it runs inside a MapLibre custom
 * layer or on an OffscreenCanvas in a worker.
 */
import type { Theme } from "@stagemap/style"
import * as Color from "../../packages/style/src/internal/color.ts"
import type { Compiled } from "./Glsl.ts"

type Palette = Theme.Palette

/** Features as columns: what an Arrow/GeoArrow record batch would hand over without a copy. */
export interface Columns {
  readonly count: number
  /** mercator x, y in [0, 1], minus `origin`, interleaved */
  readonly positions: Float32Array
  readonly origin: readonly [number, number]
  readonly attributes: Readonly<Record<string, Float32Array>>
  readonly ids: ReadonlyArray<string>
}

export const mercator = (lng: number, lat: number): [number, number] => [
  (lng + 180) / 360,
  (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / 360
]

/** Row objects → columns: the one pass over features, done wherever the data is (host, worker, server). */
export const toColumns = (
  compiled: Compiled,
  features: ReadonlyArray<{ readonly geometry: { readonly coordinates: readonly [number, number] }; readonly properties: any }>,
  idField: string
): Columns => {
  const count = features.length
  const first = count ? mercator(...features[0]!.geometry.coordinates) : [0, 0] as const
  const origin: [number, number] = [first[0], first[1]]
  const positions = new Float32Array(count * 2)
  const attributes: Record<string, Float32Array> = {}
  for (const a of compiled.attributes) attributes[a.name] = new Float32Array(count)
  const ids = new Array<string>(count)
  for (let i = 0; i < count; i++) {
    const ft = features[i]!
    const [x, y] = mercator(ft.geometry.coordinates[0], ft.geometry.coordinates[1])
    positions[i * 2] = x - origin[0]
    positions[i * 2 + 1] = y - origin[1]
    for (const a of compiled.attributes) {
      const v = a.read(ft.properties)
      attributes[a.name]![i] = a.kind === "enum" ? compiled.code(v) : Number(v)
    }
    ids[i] = String(ft.properties[idField])
  }
  return { count, positions, origin, attributes, ids }
}

export interface Renderer {
  /** Upload columns. O(bytes), no per-feature work. */
  load(columns: Columns): void
  setState(key: string, value: unknown): void
  setStatus(id: string, statusName: string, tag: string): void
  setTheme(palette: Palette): void
  /** `matrix`: mercator [0,1] → clip (MapLibre's defaultProjectionData.mainMatrix), as 16 numbers. */
  draw(matrix: ArrayLike<number>, zoom: number, width: number, height: number, pixelRatio: number): void
  dispose(): void
}

const STATUS_WIDTH = 1024

export const make = (gl: WebGL2RenderingContext, compiled: Compiled, palette: Palette): Renderer => {
  const shader = (type: number, source: string) => {
    const s = gl.createShader(type)!
    gl.shaderSource(s, source)
    gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`${gl.getShaderInfoLog(s)}\n${source}`)
    return s
  }
  const program = gl.createProgram()!
  gl.attachShader(program, shader(gl.VERTEX_SHADER, compiled.vertex))
  gl.attachShader(program, shader(gl.FRAGMENT_SHADER, compiled.fragment))
  // Attribute 0 must not be instanced: ANGLE's OpenGL backend on Mesa (Intel
  // Iris Xe, Chrome 157) drew nothing at all when it was, while SwiftShader
  // drew fine. Pin the one per-vertex attribute there.
  if (compiled.instanced) gl.bindAttribLocation(program, 0, "a_corner")
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(String(gl.getProgramInfoLog(program)))
  const u = (name: string) => gl.getUniformLocation(program, name)
  const uniforms = { matrix: u("u_matrix"), viewport: u("u_viewport"), zoom: u("u_zoom"), pixelRatio: u("u_pixelRatio"), status: u("u_status"), statusWidth: u("u_statusWidth") }

  const vao = gl.createVertexArray()!
  const buffers: Array<WebGLBuffer> = []
  const statusTexture = gl.createTexture()!
  let count = 0
  let origin: readonly [number, number] = [0, 0]
  let index = new Map<string, number>()
  let statusRows = 0
  const pending = new Map<WebGLUniformLocation, Float32Array | number>()
  const one = new Uint8Array(1)

  const setTheme = (p: Palette) => {
    for (const token of compiled.tokens) {
      const [r, g, b, a] = Color.parse(p[token])
      const loc = u(`u_t_${token}`)
      if (loc) pending.set(loc, new Float32Array([r / 255, g / 255, b / 255, a]))
    }
  }
  const setState = (key: string, value: unknown) => {
    for (const s of compiled.state) {
      if (s.key !== key) continue
      const loc = u(s.uniform)
      if (loc) pending.set(loc, s.kind === "enum" ? compiled.code(value) : Number(value))
    }
  }
  setTheme(palette)
  for (const s of compiled.state) setState(s.key, s.initial)

  return {
    load(columns) {
      count = columns.count
      origin = columns.origin
      index = new Map(columns.ids.map((id, i) => [id, i]))
      gl.bindVertexArray(vao)
      // without instancing every value is repeated for the quad's four vertices
      const perVertex = (data: Float32Array, size: number) => {
        const out = new Float32Array(data.length * 4)
        for (let i = 0; i < data.length; i += size) for (let v = 0; v < 4; v++) for (let k = 0; k < size; k++) out[(i * 4) + v * size + k] = data[i + k]!
        return out
      }
      const column = (name: string, data: Float32Array, size: number) => {
        const loc = gl.getAttribLocation(program, name)
        if (loc < 0) return
        const buffer = gl.createBuffer()!
        buffers.push(buffer)
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
        gl.bufferData(gl.ARRAY_BUFFER, compiled.instanced ? data : perVertex(data, size), gl.STATIC_DRAW)
        gl.enableVertexAttribArray(loc)
        gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0)
        gl.vertexAttribDivisor(loc, compiled.instanced ? 1 : 0)
      }
      column("a_pos", columns.positions, 2)
      if (compiled.instanced) {
        const corners = gl.createBuffer()!
        buffers.push(corners)
        gl.bindBuffer(gl.ARRAY_BUFFER, corners)
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 1, 2, 3]), gl.STATIC_DRAW)
        gl.enableVertexAttribArray(0)
        gl.vertexAttribPointer(0, 1, gl.FLOAT, false, 0, 0)
        gl.vertexAttribDivisor(0, 0)
      }
      for (const [name, data] of Object.entries(columns.attributes)) column(name, data, 1)
      if (!compiled.instanced) {
        const indices = new Uint32Array(count * 6)
        for (let i = 0; i < count; i++) indices.set([i * 4, i * 4 + 1, i * 4 + 2, i * 4 + 1, i * 4 + 3, i * 4 + 2], i * 6)
        const buffer = gl.createBuffer()!
        buffers.push(buffer)
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffer)
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)
      }
      gl.bindVertexArray(null)
      gl.bindBuffer(gl.ARRAY_BUFFER, null)
      // one byte of status per feature, all at the initial tag
      statusRows = Math.max(1, Math.ceil(count / STATUS_WIDTH))
      const initial = compiled.status[0] ? compiled.code(compiled.status[0].initial) : 0
      gl.bindTexture(gl.TEXTURE_2D, statusTexture)
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, STATUS_WIDTH, statusRows, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, new Uint8Array(STATUS_WIDTH * statusRows).fill(initial))
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.bindTexture(gl.TEXTURE_2D, null)
    },
    setState,
    setTheme,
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
      for (const [loc, value] of pending) typeof value === "number" ? gl.uniform1f(loc, value) : gl.uniform4fv(loc, value)
      pending.clear()
      // matrix × translate(origin), in doubles before it becomes float32
      const m = new Float32Array(16)
      for (let i = 0; i < 16; i++) m[i] = matrix[i]!
      for (let r = 0; r < 4; r++) m[12 + r] = matrix[r]! * origin[0] + matrix[4 + r]! * origin[1] + matrix[12 + r]!
      gl.uniformMatrix4fv(uniforms.matrix, false, m)
      gl.uniform2f(uniforms.viewport, width, height)
      gl.uniform1f(uniforms.zoom, zoom)
      gl.uniform1f(uniforms.pixelRatio, pixelRatio)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, statusTexture)
      gl.uniform1i(uniforms.status, 0)
      gl.uniform1i(uniforms.statusWidth, STATUS_WIDTH)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.disable(gl.DEPTH_TEST)
      gl.disable(gl.STENCIL_TEST)
      gl.bindVertexArray(vao)
      if (compiled.instanced) gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count)
      else gl.drawElements(gl.TRIANGLES, count * 6, gl.UNSIGNED_INT, 0)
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
