/** Shared by the page and the worker: the layer's program, the camera path and the frame loop. */
import type { Layer } from "@stagemap/style"
import { center } from "../../apps/demo/src/data.ts"
import { palettes } from "../../apps/demo/src/examples/palettes.ts"
import { stopDots } from "../../apps/demo/src/examples/staged/kit.ts"
import { compileCircle } from "../gpu-tiers/Glsl.ts"
import * as Renderer from "../gpu-tiers/Renderer.ts"

// The style module is imported on both sides, so the worker compiles the same program.
// Not instanced: see gpu-tiers/run.ts (SwiftShader).
export const program = compileCircle(stopDots.layers.find((l) => l.id === "stop-dots") as Layer.Layer, { instanced: false })

const WIDTH = 1200
const HEIGHT = 800

/** North-up mercator → clip, column-major. */
const matrix = (cx: number, cy: number, zoom: number) => {
  const world = 512 * 2 ** zoom
  const sx = (world * 2) / WIDTH
  const sy = (-world * 2) / HEIGHT
  return [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, 1, 0, -cx * sx, -cy * sy, 0, 1]
}

export interface Report {
  readonly gaps: Array<number>
}

/** Draw a slow circular pan for `ms`, one frame per animation frame; resolve with the gaps between frames. */
export const play = (gl: WebGL2RenderingContext, columns: Renderer.Columns, ms: number): Promise<Report> => {
  const renderer = Renderer.make(gl, program, palettes.light)
  renderer.load(columns)
  const [cx, cy] = Renderer.mercator(center[0], center[1])
  const gaps: Array<number> = []
  return new Promise((resolve) => {
    let start: number | undefined
    let last: number | undefined
    const tick = (now: number) => {
      start ??= now
      if (last !== undefined) gaps.push(now - last)
      last = now
      const t = (now - start) / 1000
      gl.viewport(0, 0, WIDTH, HEIGHT)
      gl.clearColor(0.957, 0.945, 0.918, 1)
      gl.clear(gl.COLOR_BUFFER_BIT)
      renderer.draw(matrix(cx + Math.cos(t) * 4e-6, cy + Math.sin(t) * 4e-6, 12.5), 12.5, WIDTH, HEIGHT, 1)
      if (now - start < ms) requestAnimationFrame(tick)
      else resolve({ gaps })
    }
    requestAnimationFrame(tick)
  })
}
