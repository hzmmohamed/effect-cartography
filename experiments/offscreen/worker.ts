/** The whole renderer, off the main thread: gets a canvas and columns once, then draws on its own clock. */
import type * as Renderer from "../gpu-tiers/Renderer.ts"
import { play } from "./scene.ts"

self.onmessage = async (e: MessageEvent<{ canvas: OffscreenCanvas; columns: Renderer.Columns; ms: number }>) => {
  const gl = e.data.canvas.getContext("webgl2", { antialias: false })!
  self.postMessage(await play(gl, e.data.columns, e.data.ms))
}
