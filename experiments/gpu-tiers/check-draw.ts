/**
 * Headless check that both shader modes draw pixels (SwiftShader).
 *
 *   node gpu-tiers/check-draw.ts
 */
import { log, open, withTimeout } from "../lib/browser.ts"
const s = await open()
try {
  for (const inst of ["0", "1"]) {
    const page = await s.browser.newPage({ viewport: { width: 1280, height: 860 } })
    page.on("console", (m) => m.type() === "error" && log("console error:", m.text()))
    await page.goto(`${s.url}gpu-tiers/index.html?n=5000&mode=gpu&instanced=${inst}`)
    await withTimeout("spike", 60_000, page.waitForFunction(() => (window as any).__spike !== undefined))
    await withTimeout("start", 60_000, page.evaluate(() => (window as any).__spike.start))
    await page.waitForTimeout(1500)
    const png = await page.locator("#map canvas").first().screenshot()
    const drawn = await page.evaluate(async (b64) => {
      const img = new Image(); img.src = `data:image/png;base64,${b64}`; await img.decode()
      const c = new OffscreenCanvas(img.width, img.height); const ctx = c.getContext("2d")!; ctx.drawImage(img, 0, 0)
      const d = ctx.getImageData(0, 0, img.width, img.height).data
      let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] !== d[0] || d[i + 1] !== d[1] || d[i + 2] !== d[2]) n++
      return n
    }, png.toString("base64"))
    log(`instanced=${inst}: ${drawn} non-background pixels`)
    await page.close()
  }
} finally { await s.close() }
