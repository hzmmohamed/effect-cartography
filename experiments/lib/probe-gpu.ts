/** What does headless Chromium give us here: which WebGL renderer, and is WebGPU there? */
import { createServer } from "node:http"
import { chromium } from "playwright-core"

const executablePath = process.env.CHROMIUM ?? process.env.STAGEMAP_CHROMIUM
if (!executablePath) throw new Error("set CHROMIUM or enter the dev shell (STAGEMAP_CHROMIUM)")

const sets: Record<string, Array<string>> = {
  swiftshader: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
  "swiftshader+webgpu": ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--enable-features=Vulkan,WebGPU", "--use-webgpu-adapter=swiftshader"],
  "gpu-vulkan": ["--enable-gpu", "--use-angle=vulkan", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--enable-features=Vulkan,WebGPU"],
  "gpu-gl": ["--enable-gpu", "--use-angle=gl", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu"],
  "default": []
}

// WebGPU needs a secure context: about:blank has none, localhost does
const server = createServer((_, res) => res.setHeader("content-type", "text/html").end("<!doctype html>")).listen(0)
const origin = `http://localhost:${(server.address() as { port: number }).port}/`

for (const [name, args] of Object.entries(sets)) {
  const browser = await chromium.launch({ executablePath, args })
  try {
    const page = await browser.newPage()
    await page.goto(origin)
    const out = await Promise.race([
      page.evaluate(async () => {
        const c = document.createElement("canvas")
        const gl = c.getContext("webgl2")
        const ext = gl?.getExtension("WEBGL_debug_renderer_info")
        const renderer = gl && ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl ? "webgl2 (no debug info)" : "no webgl2"
        const gpu = (navigator as any).gpu
        let webgpu = "navigator.gpu missing"
        if (gpu) {
          const a = await gpu.requestAdapter().catch((e: unknown) => String(e))
          webgpu = a && typeof a === "object" ? `adapter: ${a.info?.vendor} ${a.info?.architecture} ${a.info?.description} fallback=${a.info?.isFallbackAdapter ?? a.isFallbackAdapter}` : `no adapter (${a})`
        }
        const off = typeof OffscreenCanvas !== "undefined" && !!new OffscreenCanvas(4, 4).getContext("webgl2")
        return { renderer, webgpu, offscreenWebgl2: off, sab: typeof SharedArrayBuffer !== "undefined", coi: crossOriginIsolated }
      }),
      new Promise((r) => setTimeout(() => r("timed out"), 15_000))
    ])
    console.log(name, JSON.stringify(out))
  } catch (e) {
    console.log(name, "failed:", String(e).split("\n")[0])
  } finally {
    await browser.close()
  }
}
server.close()
