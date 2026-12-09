/**
 * Headless check that the remote runner works end to end, in its quick mode:
 *
 *   node typegpu/check-remote.ts [--canvas]
 *
 * Starts serve-remote.ts on a free port, opens remote.html?quick&auto in
 * headless Chromium (software WebGL and WebGPU, WebGPU to a texture) and
 * prints what came back. Writes typegpu/results-quick.json. `--canvas` leaves
 * WebGPU on the overlay canvas, as on a real GPU: here that path fails (software
 * WebGPU cannot present) and the runner's fallback to a texture is what is checked.
 */
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { chromium } from "playwright-core"
import { log, withTimeout } from "../lib/browser.ts"

const out = new URL("./results-quick.json", import.meta.url).pathname
const server = spawn(process.execPath, [new URL("./serve-remote.ts", import.meta.url).pathname, "--port", "0", "--out", out], { stdio: ["ignore", "pipe", "inherit"] })
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
try {
  const port = await withTimeout("server start", 30_000, new Promise<number>((resolve) => {
    server.stdout.on("data", (chunk) => {
      const text = String(chunk)
      process.stdout.write(text)
      const m = /on port (\d+)/.exec(text)
      if (m) resolve(Number(m[1]))
    })
  }))
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM ?? process.env.STAGEMAP_CHROMIUM!,
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu"]
  })
  const page = await browser.newPage({ viewport: { width: 1300, height: 1400 } })
  page.on("pageerror", (e) => log("page error:", String(e).slice(0, 300)))
  await withTimeout("goto", 30_000, page.goto(`http://localhost:${port}/typegpu/remote.html?quick&auto${process.argv.includes("--canvas") ? "" : "&target=texture"}`))
  let last = ""
  const deadline = Date.now() + 270_000
  for (;;) {
    const status = await page.locator("#status").textContent() ?? ""
    if (status !== last) log(last = status)
    if (/^Done|^Failed/.test(status)) break
    if (Date.now() > deadline) throw new Error(`timed out; last status: ${status}`)
    await new Promise((r) => setTimeout(r, 1000))
  }
  log(await page.locator("#gpu").textContent() ?? "")
  const data = JSON.parse(readFileSync(out, "utf8"))
  log("webgpu:", JSON.stringify(data.webgpu).slice(0, 300))
  log("drawnPixels:", JSON.stringify(data.drawnPixels))
  log("failures:", JSON.stringify(data.failures))
  for (const r of data.rows) log(`${r.stops} ${r.mode} ${r.scenario}: median ${Number(r.medianMs).toFixed(1)} ms${r.error ? ` FAILED ${r.error}` : ""}`)
  for (const e of data.evaluate) log("evaluate agreement:", JSON.stringify(e.agreement))
} finally {
  await browser?.close()
  server.kill()
}
