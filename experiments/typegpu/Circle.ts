/**
 * The hand-written half of the circle layer, as `'use gpu'` TypeScript: where a
 * quad's corners go and how a fragment is shaded. Shared by the WebGPU
 * renderer and the WebGL one; only how a feature and its status are fetched
 * differs between them (WebGpu.ts, Gl.ts).
 *
 * Arithmetic on vectors goes through `std.*` so that plain `tsc` checks it
 * (TypeGPU's operator overloading needs its `tsover` TypeScript fork).
 */
import { d, std, tgpu } from "typegpu"
import { Camera, type Reads, Styled } from "./Tgsl.ts"

/** Vertex → fragment. `flat`: one value per circle, taken from the first vertex. */
export const Varyings = {
  color: d.interpolate("flat", d.vec4f),
  stroke: d.interpolate("flat", d.vec4f),
  radius: d.interpolate("flat", d.f32),
  strokeWidth: d.interpolate("flat", d.f32),
  extrude: d.vec2f
}

/** Corner 0..3 of a triangle strip → (-1,-1), (1,-1), (-1,1), (1,1). */
export const cornerOf = tgpu.fn([d.u32], d.vec2f)((i) => {
  "use gpu"
  return d.vec2f(d.f32(i & 1) * 2 - 1, d.f32(i >>> 1) * 2 - 1)
})

export const make = (camera: Reads<d.Infer<typeof Camera>>) => {
  /** Clip-space position of one corner of a feature's quad; off screen when the feature is hidden. */
  const place = tgpu.fn([d.vec2f, Styled, d.vec2f], d.vec4f)((pos, styled, corner) => {
    "use gpu"
    const centre = std.mul(camera.$.matrix, d.vec4f(pos, 0, 1))
    const size = styled.radius + styled.strokeWidth + 1
    const offset = std.div(std.mul(corner, size * 2 * centre.w), camera.$.viewport)
    const shown = d.vec4f(std.add(centre.xy, offset), centre.z, centre.w)
    return std.select(d.vec4f(2, 2, 2, 1), shown, styled.visible === 1)
  })

  /** The same edge maths as MapLibre's circle fragment shader. */
  const fragment = tgpu.fragmentFn({ in: Varyings, out: d.vec4f })((v) => {
    "use gpu"
    const total = v.radius + v.strokeWidth
    const dist = (std.length(v.extrude) * (total + 1)) / total
    const blur = -1 / camera.$.pixelRatio / total
    const opacity = std.smoothstep(0, blur, dist - 1)
    const edge = std.smoothstep(blur, 0, dist - v.radius / total)
    const stroke = std.select(edge, d.f32(0), v.strokeWidth < 0.01)
    return std.mul(std.mix(v.color, v.stroke, stroke), opacity)
  })

  return { place, fragment }
}
