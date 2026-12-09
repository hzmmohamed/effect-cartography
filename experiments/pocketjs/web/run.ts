/**
 * The tape recorded in Node, replayed in headless Chromium through the same
 * PocketJS wasm core. Passes when every frame hash equals tape/golden.json.
 *
 *   node pocketjs/web/run.ts
 *
 * Writes web/results.json and web/shot.png (the live page after the tape).
 */
import { readFileSync, writeFileSync } from "node:fs"
import { log, open, withTimeout } from "../../lib/browser.ts"

const here = new URL("./", import.meta.url).pathname
const tape = JSON.parse(readFileSync(`${here}../tape/tape.json`, "utf8"))
const golden = JSON.parse(readFileSync(`${here}../tape/golden.json`, "utf8")) as Array<string>

const session = await open()
let failed = false
try {
  const page = await session.browser.newPage({ viewport: { width: 1040, height: 760 } })
  page.on("pageerror", (e) => log("page error:", String(e)))
  page.on("console", (m) => m.type() === "error" && log("console error:", m.text()))
  page.on("response", (r) => r.status() >= 400 && log(`${r.status()}:`, r.url()))
  log("open the page")
  await withTimeout("goto", 30_000, page.goto(`${session.url}pocketjs/web/index.html?headless`))
  await withTimeout("boot", 60_000, page.waitForFunction(() => window.__pocket !== undefined))
  log("replay the tape in the page")
  const t = performance.now()
  const got = await withTimeout("replay", 120_000, page.evaluate((tp) => window.__pocket.replay(tp), tape))
  const ms = +(performance.now() - t).toFixed(1)
  const at = got.findIndex((h, i) => h !== golden[i])
  const userAgent = await page.evaluate(() => window.__pocket.userAgent)
  failed = at >= 0 || got.length !== golden.length
  const results = { frames: got.length, firstDivergenceFromNode: at, replayMs: ms, userAgent, node: process.version }
  writeFileSync(`${here}results.json`, JSON.stringify(results, null, 2) + "\n")
  log(JSON.stringify(results))

  log("live page: press Replay, wait for the tape to finish")
  await withTimeout("goto", 30_000, page.goto(`${session.url}pocketjs/web/index.html`))
  await withTimeout("boot", 60_000, page.waitForFunction(() => window.__pocket !== undefined))
  await page.click("#replay")
  await withTimeout("tape", 120_000, page.waitForFunction(() => /^frame (3[6-9]\d|[4-9]\d\d)/.test(document.querySelector("#status")!.textContent ?? "")))
  await page.screenshot({ path: `${here}shot.png` })
} finally {
  await session.close()
}
process.exit(failed ? 1 : 0)
