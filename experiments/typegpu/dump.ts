/**
 * Print what TypeGPU generates for the demo layer, without a GPU:
 *
 *   node --import ./typegpu/preload.mjs typegpu/dump.ts [--write]
 *
 * `--write` saves it to typegpu/generated/ (stop-dots.wgsl, .vert.glsl, .frag.glsl).
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { tgpu } from "typegpu"
import { bridge, compiled } from "./demo.ts"
import * as Compute from "./Compute.ts"
import * as Gl from "./Gl.ts"
import * as WebGpu from "./WebGpu.ts"

process.on("uncaughtException", (e) => {
  process.stdout.write(`${String(e).slice(0, 1500)}\n`)
  process.exit(1)
})

const gpu = WebGpu.shaders(compiled, bridge)
const wgsl = tgpu.resolve([gpu.vertex, gpu.fragment])
const kernel = tgpu.resolve([Compute.kernel(compiled, bridge).kernel])
const gl = Gl.shaders(compiled, bridge)
const out = { "stop-dots.wgsl": wgsl, "stop-dots.compute.wgsl": kernel, "stop-dots.vert.glsl": gl.vertex, "stop-dots.frag.glsl": gl.fragment }
if (process.argv.includes("--write")) {
  mkdirSync(new URL("./generated/", import.meta.url), { recursive: true })
  for (const [name, text] of Object.entries(out)) writeFileSync(new URL(`./generated/${name}`, import.meta.url), text)
}
for (const [name, text] of Object.entries(out)) process.stdout.write(`\n// ---- ${name} (${text.length} bytes)\n${text}\n`)
process.stdout.write(`\ntiers ${JSON.stringify(compiled.tiers)}\nattributes ${JSON.stringify(gl.attributes)}\n`)
