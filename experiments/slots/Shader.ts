/**
 * The slot table as a GPU consumer: a circle layer drawn with one slot
 * attribute per feature and the palette in a float texture, next to
 * `gpu-tiers`' shader, which compiles every tier of the expression into GLSL.
 *
 *   gpu-tiers              this
 *   a_load, a_mode, a_route   a_slot (u16) + the radius' feature part (a_h0)
 *   9 token uniforms          palette texture: rows = slots, columns = role × status tag, + visible
 *   state uniform             the palette's `visible` column
 *   status texel              status texel, which picks the palette column
 *
 * Properties the palette does not carry (radius, which reads zoom and a
 * continuous field) stay an expression: their feature-only subtrees become
 * attributes and the rest compiles to GLSL, the same cut `Split` makes.
 */
import type { Layer as L, Theme } from "@stagemap/style"
import { mapChildren, type Node, walk } from "../../packages/style/src/internal/node.ts"
import { featureOnly, type Role, type Table, texture } from "./Slots.ts"
import * as Evaluate from "../../packages/style/src/Evaluate.ts"

type Layer = L.Layer
type Palette = Theme.Palette

const f = (x: number) => (Number.isInteger(x) ? x.toFixed(1) : String(x))

/** Numbers only: what is left of a size expression once its feature parts are attributes. */
const glsl = (n: Node): string => {
  switch (n._tag) {
    case "Lit":
      return f(Number(n.value))
    case "Zoom":
      return "u_zoom"
    case "Get":
      return `a_${n.field.replace(/[^A-Za-z0-9]/g, "_")}`
    case "Call": {
      const [a, b] = n.args
      if (["+", "-", "*", "/"].includes(n.op)) return `(${glsl(a!)} ${n.op} ${glsl(b!)})`
      if (n.op === "min" || n.op === "max") return `${n.op}(${glsl(a!)}, ${glsl(b!)})`
      break
    }
    case "Curve": {
      if (n.kind !== "interpolate") break
      const x = glsl(n.input)
      let out = glsl(n.stops[0]![1])
      for (let i = 1; i < n.stops.length; i++) {
        const [z0] = n.stops[i - 1]!
        const [z1, o] = n.stops[i]!
        out = `mix(${out}, ${glsl(o)}, clamp((${x} - ${f(z0)}) / ${f(z1 - z0)}, 0.0, 1.0))`
      }
      return out
    }
  }
  throw new Error(`no GLSL for ${n._tag}`)
}

export interface Compiled {
  readonly vertex: string
  readonly fragment: string
  /** Per-feature float attributes for the non-palette properties. */
  readonly holes: ReadonlyArray<{ readonly name: string; readonly node: Node }>
  readonly roles: ReadonlyArray<Role>
  readonly tags: ReadonlyArray<string>
  /** The status tag every feature starts at. */
  readonly initial: string
  readonly layerIndex: number
}

export const compile = (table: Table, layerIndex: number): Compiled => {
  const layer: Layer = table.layers[layerIndex]!
  const roles: ReadonlyArray<Role> = ["fill", "stroke", "strokeWidth"]
  const info = table.info[layerIndex]!
  for (const r of roles) if (!info.roles.includes(r)) throw new Error(`${layer.id} has no ${r}`)
  if (info.holes.length) throw new Error(`${layer.id}: a palette role has a hole (${info.holes.map((h) => h.node).join(", ")}); compile it as an expression instead`)
  // the status tags come from the layer itself: no row may have been interned yet
  let tags: ReadonlyArray<string> = ["_"]
  for (const n of Object.values(layer.paint)) walk(n, (m) => m._tag === "Status" && (tags = m.status.tags))
  const holes: Array<{ name: string; node: Node }> = []
  const cut = (n: Node): Node => {
    if (featureOnly(n)) {
      const name = `h${holes.length}`
      holes.push({ name, node: n })
      return { _tag: "Get", source: "$", field: name }
    }
    return mapChildren(n, cut)
  }
  const radius = glsl(cut(layer.paint["circle-radius"]!))
  const T = tags.length
  const W = roles.length * T + 1
  const vertex = `#version 300 es
precision highp float;
precision highp int;
uniform mat4 u_matrix;
uniform vec2 u_viewport;
uniform float u_zoom;
uniform highp sampler2D u_palette;
uniform highp usampler2D u_status;
uniform int u_statusWidth;
in vec2 a_pos;
in highp uint a_slot;
${holes.map((h) => `in float a_${h.name};`).join("\n")}
flat out vec4 v_color;
flat out vec4 v_stroke;
flat out float v_radius;
flat out float v_strokeWidth;
out vec2 v_extrude;
const vec2 corners[4] = vec2[4](vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0), vec2(1.0, 1.0));
void main() {
  int feature = gl_VertexID / 4;
  int status = int(texelFetch(u_status, ivec2(feature % u_statusWidth, feature / u_statusWidth), 0).r);
  int slot = int(a_slot);
  vec4 fill = texelFetch(u_palette, ivec2(${0 * T} + status, slot), 0);
  vec4 stroke = texelFetch(u_palette, ivec2(${1 * T} + status, slot), 0);
  v_strokeWidth = texelFetch(u_palette, ivec2(${2 * T} + status, slot), 0).r;
  bool visible = texelFetch(u_palette, ivec2(${W - 1}, slot), 0).r > 0.5;
  v_radius = ${radius};
  // premultiplied, as MapLibre blends
  v_color = vec4(fill.rgb * fill.a, fill.a);
  v_stroke = vec4(stroke.rgb * stroke.a, stroke.a);
  vec2 corner = corners[gl_VertexID % 4];
  v_extrude = corner;
  vec4 centre = u_matrix * vec4(a_pos, 0.0, 1.0);
  float size = v_radius + v_strokeWidth + 1.0;
  gl_Position = visible ? vec4(centre.xy + corner * size * 2.0 / u_viewport * centre.w, centre.zw) : vec4(2.0, 2.0, 2.0, 1.0);
}
`
  // identical to gpu-tiers' fragment shader
  const fragment = `#version 300 es
precision highp float;
uniform float u_pixelRatio;
flat in vec4 v_color;
flat in vec4 v_stroke;
flat in float v_radius;
flat in float v_strokeWidth;
in vec2 v_extrude;
out vec4 fragColor;
void main() {
  float total = v_radius + v_strokeWidth;
  float d = length(v_extrude) * (total + 1.0) / total;
  float blur = -1.0 / u_pixelRatio / total;
  float opacity = smoothstep(0.0, blur, d - 1.0);
  float stroke = v_strokeWidth < 0.01 ? 0.0 : smoothstep(blur, 0.0, d - v_radius / total);
  fragColor = opacity * mix(v_color, v_stroke, stroke);
}
`
  let initial = tags[0]!
  for (const n of Object.values(layer.paint)) walk(n, (m) => m._tag === "Status" && (initial = m.status.initial))
  return { vertex, fragment, holes, roles, tags, initial, layerIndex }
}

const mercator = (lng: number, lat: number): [number, number] => [
  (lng + 180) / 360,
  (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / 360
]

export interface Columns {
  readonly count: number
  readonly positions: Float32Array
  readonly origin: readonly [number, number]
  readonly holes: ReadonlyArray<Float32Array>
  readonly slots: Uint16Array
  readonly ids: ReadonlyArray<string>
}

/** One pass over the features: position, hole values, slot. The slot comes from the shared table. */
export const toColumns = (
  table: Table,
  compiled: Compiled,
  features: ReadonlyArray<{ readonly geometry: { readonly coordinates: readonly [number, number] }; readonly properties: any }>,
  idField: string
): Columns => {
  const count = features.length
  const first = count ? mercator(...features[0]!.geometry.coordinates) : [0, 0] as const
  const origin: [number, number] = [first[0], first[1]]
  const positions = new Float32Array(count * 2)
  const holes = compiled.holes.map(() => new Float32Array(count))
  const slots = new Uint16Array(count)
  const ids = new Array<string>(count)
  features.forEach((ft, i) => {
    const [x, y] = mercator(ft.geometry.coordinates[0], ft.geometry.coordinates[1])
    positions[i * 2] = x - origin[0]
    positions[i * 2 + 1] = y - origin[1]
    compiled.holes.forEach((h, k) => (holes[k]![i] = Number(Evaluate.node(h.node, { properties: ft.properties }))))
    slots[i] = table.slotOf(compiled.layerIndex, ft.properties)
    ids[i] = String(ft.properties[idField])
  })
  return { count, positions, origin, holes, slots, ids }
}

export interface Uploads {
  calls: number
  bytes: number
}

export interface Renderer {
  load(columns: Columns): void
  setTheme(palette: Palette): void
  setState(state: Readonly<Record<string, unknown>>): void
  setStatus(id: string, tag: string): void
  draw(matrix: ArrayLike<number>, zoom: number, width: number, height: number, pixelRatio: number): void
  /** Vertex bytes per feature (four vertices), as uploaded. */
  readonly vertexBytesPerFeature: number
  readonly uploads: Uploads
  dispose(): void
}

const STATUS_WIDTH = 1024

export const make = (gl: WebGL2RenderingContext, table: Table, compiled: Compiled, palette: Palette): Renderer => {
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
  gl.bindAttribLocation(program, 0, "a_pos")
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(String(gl.getProgramInfoLog(program)))
  const u = (name: string) => gl.getUniformLocation(program, name)
  const uniforms = { matrix: u("u_matrix"), viewport: u("u_viewport"), zoom: u("u_zoom"), pixelRatio: u("u_pixelRatio"), palette: u("u_palette"), status: u("u_status"), statusWidth: u("u_statusWidth") }
  const vao = gl.createVertexArray()!
  const buffers: Array<WebGLBuffer> = []
  const statusTexture = gl.createTexture()!
  const paletteTexture = gl.createTexture()!
  const uploads: Uploads = { calls: 0, bytes: 0 }
  let count = 0
  let origin: readonly [number, number] = [0, 0]
  let index = new Map<string, number>()
  let vertexBytes = 0
  let theme = palette
  let state: Readonly<Record<string, unknown>> = {}
  const one = new Uint8Array(1)

  const upload = (full: boolean) => {
    const t = texture(table, compiled.roles, compiled.tags, { palette: theme, state })
    gl.bindTexture(gl.TEXTURE_2D, paletteTexture)
    if (full) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, t.width, t.height, 0, gl.RGBA, gl.FLOAT, t.data)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      uploads.bytes += t.data.byteLength
    } else {
      // state only touches the `visible` column: one texel per slot
      const col = new Float32Array(t.height * 4)
      for (let s = 0; s < t.height; s++) col.set(t.data.subarray((s * t.width + t.width - 1) * 4, (s * t.width + t.width) * 4), s * 4)
      gl.texSubImage2D(gl.TEXTURE_2D, 0, t.width - 1, 0, 1, t.height, gl.RGBA, gl.FLOAT, col)
      uploads.bytes += col.byteLength
    }
    uploads.calls++
    gl.bindTexture(gl.TEXTURE_2D, null)
  }
  upload(true)

  return {
    get vertexBytesPerFeature() {
      return vertexBytes
    },
    uploads,
    load(columns) {
      count = columns.count
      origin = columns.origin
      index = new Map(columns.ids.map((id, i) => [id, i]))
      gl.bindVertexArray(vao)
      const perVertex = <A extends Float32Array | Uint16Array>(data: A, size: number): A => {
        const out = new (data.constructor as new (n: number) => A)(data.length * 4)
        for (let i = 0; i < data.length; i += size) for (let v = 0; v < 4; v++) for (let k = 0; k < size; k++) out[i * 4 + v * size + k] = data[i + k]!
        return out
      }
      const column = (name: string, data: Float32Array | Uint16Array, size: number, integer: boolean) => {
        const loc = gl.getAttribLocation(program, name)
        if (loc < 0) return
        const buffer = gl.createBuffer()!
        buffers.push(buffer)
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
        const v = perVertex(data, size)
        gl.bufferData(gl.ARRAY_BUFFER, v, gl.STATIC_DRAW)
        vertexBytes += v.byteLength / count
        gl.enableVertexAttribArray(loc)
        if (integer) gl.vertexAttribIPointer(loc, size, gl.UNSIGNED_SHORT, 0, 0)
        else gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0)
      }
      vertexBytes = 0
      column("a_pos", columns.positions, 2, false)
      column("a_slot", columns.slots, 1, true)
      compiled.holes.forEach((h, k) => column(`a_${h.name}`, columns.holes[k]!, 1, false))
      const indices = new Uint32Array(count * 6)
      for (let i = 0; i < count; i++) indices.set([i * 4, i * 4 + 1, i * 4 + 2, i * 4 + 1, i * 4 + 3, i * 4 + 2], i * 6)
      const ib = gl.createBuffer()!
      buffers.push(ib)
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib)
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)
      gl.bindVertexArray(null)
      gl.bindBuffer(gl.ARRAY_BUFFER, null)
      const rows = Math.max(1, Math.ceil(count / STATUS_WIDTH))
      const initial = Math.max(0, compiled.tags.indexOf(compiled.initial))
      gl.bindTexture(gl.TEXTURE_2D, statusTexture)
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, STATUS_WIDTH, rows, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, new Uint8Array(STATUS_WIDTH * rows).fill(initial))
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.bindTexture(gl.TEXTURE_2D, null)
    },
    setTheme(p) {
      theme = p
      upload(true)
    },
    setState(s) {
      state = s
      upload(false)
    },
    setStatus(id, tag) {
      const i = index.get(id)
      if (i === undefined) return
      one[0] = compiled.tags.indexOf(tag)
      gl.bindTexture(gl.TEXTURE_2D, statusTexture)
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
      gl.texSubImage2D(gl.TEXTURE_2D, 0, i % STATUS_WIDTH, Math.floor(i / STATUS_WIDTH), 1, 1, gl.RED_INTEGER, gl.UNSIGNED_BYTE, one)
      gl.bindTexture(gl.TEXTURE_2D, null)
    },
    draw(matrix, zoom, width, height, pixelRatio) {
      if (count === 0) return
      gl.useProgram(program)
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
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, paletteTexture)
      gl.uniform1i(uniforms.palette, 1)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.disable(gl.DEPTH_TEST)
      gl.disable(gl.STENCIL_TEST)
      gl.bindVertexArray(vao)
      gl.drawElements(gl.TRIANGLES, count * 6, gl.UNSIGNED_INT, 0)
      gl.bindVertexArray(null)
      gl.activeTexture(gl.TEXTURE0)
    },
    dispose() {
      for (const b of buffers) gl.deleteBuffer(b)
      gl.deleteTexture(statusTexture)
      gl.deleteTexture(paletteTexture)
      gl.deleteVertexArray(vao)
      gl.deleteProgram(program)
    }
  }
}
