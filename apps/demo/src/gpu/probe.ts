// The generated GLSL, run on the GPU and checked against Evaluate. For each gpu
// layer of the demo style, a transform-feedback program computes every property
// exactly as the drawing program does (`Gpu.Glsl.probe`: same printer, same
// inputs) for a few thousand features, under random zooms, states, statuses and
// themes, and reads the values back. The unit tests check the same logic through
// the JavaScript mirror; this checks the GLSL text itself.
import { Evaluate, Gpu, type Layer, type Theme } from "@stagemap/style"
import { generate, routeIds } from "../data.ts"
import { palettes } from "../examples/palettes.ts"
import { transit } from "../examples/staged/style.ts"
import { compile } from "./driver.ts"

export interface ProbeResult {
  readonly layer: string
  readonly renderer: string
  readonly checked: number
  readonly mismatches: number
  readonly examples: ReadonlyArray<string>
}

const close = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b))

export const runProbe = (n = 3000, rounds = 6): ReadonlyArray<ProbeResult> => {
  const compiled = compile({ target: "gpu", instanced: "off" }, "light")
  const canvas = new OffscreenCanvas(1, 1)
  const gl = canvas.getContext("webgl2")
  if (!gl) throw new Error("no WebGL2")
  const net = generate(n)
  const ext = gl.getExtension("WEBGL_debug_renderer_info")
  const renderer = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER))
  let seed = 99
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)

  return compiled.gpu!.layers.map((plan) => {
    const layer = transit.layers.find((l) => l.id === plan.id) as Layer.Layer<string>
    const rows = plan.source === "stops" ? net.stops : net.routes
    const dict = new Gpu.Encode.Dictionary(plan.dictionary)
    const cols = Gpu.Columns.build(plan, dict, rows)
    const probe = Gpu.Glsl.probe(plan)

    const shader = (type: number, src: string) => {
      const s = gl.createShader(type)!
      gl.shaderSource(s, src)
      gl.compileShader(s)
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`${gl.getShaderInfoLog(s)}\n${src}`)
      return s
    }
    const program = gl.createProgram()!
    gl.attachShader(program, shader(gl.VERTEX_SHADER, probe.vertex))
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, probe.fragment))
    gl.transformFeedbackVaryings(program, probe.outputs.map((_, i) => `o${i}`), gl.INTERLEAVED_ATTRIBS)
    gl.bindAttribLocation(program, 0, "a_index")
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(String(gl.getProgramInfoLog(program)))
    gl.useProgram(program)

    const vao = gl.createVertexArray()!
    gl.bindVertexArray(vao)
    for (const [name, col] of cols.vertex) {
      const at = gl.getAttribLocation(program, name)
      if (at < 0) continue
      const b = gl.createBuffer()!
      gl.bindBuffer(gl.ARRAY_BUFFER, b)
      gl.bufferData(gl.ARRAY_BUFFER, col.data, gl.STATIC_DRAW)
      gl.enableVertexAttribArray(at)
      gl.vertexAttribPointer(at, col.size, gl.FLOAT, false, 0, 0)
    }
    const width = probe.outputs.reduce((s, o) => s + (o.ty === "color" ? 4 : 1), 0)
    const out = gl.createBuffer()!
    gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, out)
    gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, cols.count * width * 4, gl.STREAM_READ)
    const tf = gl.createTransformFeedback()!
    const texture = gl.createTexture()!
    const statusRows = Math.max(1, Math.ceil(cols.features / Gpu.Glsl.STATUS_WIDTH))
    const status = new Uint8Array(statusRows * Gpu.Glsl.STATUS_WIDTH * 4)

    let checked = 0
    let mismatches = 0
    const examples: Array<string> = []
    for (let round = 0; round < rounds; round++) {
      const palette: Theme.Palette = round % 2 ? palettes.dark : palettes.light
      const zoom = 9 + rand() * 9
      const state = { selectedRoute: rand() < 0.4 ? null : routeIds[Math.floor(rand() * routeIds.length)]! }
      gl.uniform1f(gl.getUniformLocation(program, "u_zoom"), zoom)
      plan.state.forEach((s, i) => gl.uniform1f(gl.getUniformLocation(program, s.uniform), Gpu.Encode.encode(dict, state[s.key as "selectedRoute"])))
      plan.theme.forEach((t, i) => gl.uniform4fv(gl.getUniformLocation(program, `u_theme${i}`), Gpu.Encode.rgba(Evaluate.node(t.node, { palette }))))
      // a random status per feature
      const tags: Array<Record<string, string>> = []
      for (let f = 0; f < cols.features; f++) {
        const mine: Record<string, string> = {}
        plan.status.forEach((s, c) => {
          const k = Math.floor(rand() * s.tags.length)
          status[f * 4 + c] = k
          mine[s.name] = s.tags[k]!
        })
        tags.push(mine)
      }
      if (plan.status.length) {
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, texture)
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8UI, Gpu.Glsl.STATUS_WIDTH, statusRows, 0, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, status)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
        gl.uniform1i(gl.getUniformLocation(program, "u_status"), 0)
      }
      gl.enable(gl.RASTERIZER_DISCARD)
      gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, tf)
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, out)
      gl.beginTransformFeedback(gl.POINTS)
      gl.drawArrays(gl.POINTS, 0, cols.count)
      gl.endTransformFeedback()
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null)
      gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null)
      gl.disable(gl.RASTERIZER_DISCARD)
      const got = new Float32Array(cols.count * width)
      gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, out)
      gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, got)

      for (let i = 0; i < cols.count; i++) {
        const f = cols.featureOf[i]!
        const env = { zoom, properties: cols.rows[f]!.properties as Record<string, unknown>, state, status: tags[f]!, palette }
        let at = i * width
        for (const o of probe.outputs) {
          const node = o.name === "visible" ? layer.visibleWhen : layer.paint[o.name]
          const size = o.ty === "color" ? 4 : 1
          if (node) {
            const v = Evaluate.node(node, env)
            const want = o.ty === "color" ? [...Gpu.Encode.rgba(v)] : [o.ty === "bool" ? (v ? 1 : 0) : (v as number)]
            const have = [...got.subarray(at, at + size)]
            checked++
            if (!want.every((w, k) => close(have[k]!, w, o.ty === "color" ? 1e-3 : 1e-4))) {
              mismatches++
              if (examples.length < 5) examples.push(`${o.name} of ${String(cols.ids[f])} at z${zoom.toFixed(2)}: shader ${have.map((x) => x.toFixed(4))} vs Evaluate ${want.map((x) => x.toFixed(4))}`)
            }
          }
          at += size
        }
      }
    }
    gl.deleteProgram(program)
    return { layer: plan.id, renderer, checked, mismatches, examples }
  })
}
