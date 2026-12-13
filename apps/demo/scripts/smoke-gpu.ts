/**
 * Drive the GPU page in headless Chromium (SwiftShader) and check the gpu target:
 *
 * 1. the gpu layers draw (pixels read back from the frame);
 * 2. the generated GLSL computes what `Evaluate` computes, on the GPU
 *    (transform feedback over every property of every gpu layer);
 * 3. hover and click pick the stop under the pointer; a route filter hides
 *    stops from picking; a theme switch rebuilds no program; instancing does;
 * 4. the picture matches MapLibre's rendering of the same style: the share of
 *    drawn pixels that differ by more than 32/255 must stay under 3%;
 * 5. the load path: the stops' columns were built in the column worker (it
 *    loads, and resolves `stops.load` by name), and MapLibre gets the stops
 *    only once the camera reaches the labels' minzoom (14), with only the
 *    fields the labels read.
 *
 *   pnpm smoke   (or: node scripts/smoke-gpu.ts)
 *
 * Every step has its own timeout and prints as it goes.
 */
import { mkdirSync } from "node:fs"
import { chromium, type Page } from "playwright-core"
import { createServer } from "vite"

const executablePath = process.env.CHROMIUM ?? process.env.STAGEMAP_CHROMIUM
if (!executablePath) throw new Error("set CHROMIUM or enter the dev shell")
const stamp = () => new Date().toISOString().slice(11, 19)
const say = (...xs: Array<unknown>) => process.stdout.write(`${stamp()} ${xs.map(String).join(" ")}\n`)
const within = <A>(label: string, ms: number, p: Promise<A>) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms} ms: ${label}`)), ms))])

const cap = setTimeout(() => {
  console.error("giving up after 5 minutes")
  process.exit(2)
}, 5 * 60_000)
const server = await createServer({ root: new URL("..", import.meta.url).pathname, server: { port: 0 }, logLevel: "error" })
await server.listen()
const base = server.resolvedUrls!.local[0]!
const browser = await chromium.launch({ executablePath, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] })
const errors: Array<string> = []
const shots = new URL("../dist-shots/", import.meta.url).pathname
mkdirSync(shots, { recursive: true })

const open = async (query: string): Promise<Page> => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } })
  page.on("pageerror", (e) => errors.push(String(e)))
  page.on("console", (m) => {
    if (m.type() === "error" && !m.location().url.endsWith("/favicon.ico")) errors.push(m.text())
  })
  await within("goto", 30_000, page.goto(`${base}?${query}#gpu`))
  await within("loaded", 60_000, page.waitForFunction(() => window.__gpu !== undefined))
  await within("loaded", 60_000, page.evaluate(() => window.__gpu!.loaded.then(() => undefined)))
  return page
}

try {
  // ── 1–3: the gpu target, interactively ──
  const page = await open("target=gpu&instanced=off&n=5000")
  const drawn = await within("drawn", 20_000, page.evaluate(() => window.__gpu!.driver.drawn()))
  say("drawn pixels (gpu, 5k):", drawn)
  if (drawn < 1000) errors.push(`the gpu layers drew ${drawn} pixels`)

  const probe = await within("probe", 60_000, page.evaluate(() => window.__gpu!.probe(3000, 6)))
  for (const r of probe) {
    say(`GLSL vs Evaluate, ${r.layer}: ${r.checked} values, ${r.mismatches} mismatches (${r.renderer})`)
    if (r.mismatches) errors.push(`GLSL disagrees with Evaluate on ${r.layer}: ${r.examples.join(" | ")}`)
  }

  // a visible stop, in screen pixels
  const target = await page.evaluate(() => {
    const d = window.__gpu!.driver
    const view = d.live.gpu!.layers().find((l) => l.id === "stop-dots")!
    const { width, height } = d.map.getCanvas().getBoundingClientRect()
    for (let i = view.columns!.count - 1; i >= 0; i--) {
      const f = view.columns!.rows[i]!
      const c = (f.geometry as unknown as { coordinates: [number, number] }).coordinates
      const p = d.map.project(c)
      if (p.x < 40 || p.y < 40 || p.x > width - 40 || p.y > height - 40) continue
      const picked = d.pick(p.x, p.y)
      if (picked._tag === "Some" && picked.value.id === view.columns!.ids[i]) {
        const props = f.properties as { name: string; route: string; id: string }
        return { x: p.x, y: p.y, name: props.name, route: props.route, id: props.id }
      }
    }
    return undefined
  })
  if (!target) errors.push("no pickable stop found")
  else {
    const box = (await page.locator(".map").first().boundingBox())!
    await page.mouse.move(box.x + target.x, box.y + target.y)
    await page.waitForTimeout(300)
    const hover = (await page.locator(".controls .hint").textContent()) ?? ""
    say("hover:", target.name, "→", hover)
    if (!hover.includes(target.name)) errors.push(`hover did not find ${target.name}: ${hover}`)
    await page.mouse.click(box.x + target.x, box.y + target.y)
    await page.waitForTimeout(500)
    const log = (await page.locator(".gpu-log li").first().textContent()) ?? ""
    say("click:", log)
    if (!log.includes(`select ${target.id}`)) errors.push(`click did not select ${target.id}: ${log}`)

    const other = target.route === "R3" ? "R4" : "R3"
    await page.selectOption('select[aria-label="selected route"]', other)
    await page.waitForTimeout(500)
    const hidden = await page.evaluate(([x, y]) => window.__gpu!.driver.pick(x!, y!)._tag, [target.x, target.y])
    say(`route filter ${other}: the ${target.route} stop under the pointer →`, hidden === "None" ? "not picked" : "picked")
    if (hidden !== "None") {
      const id = await page.evaluate(([x, y]) => {
        const p = window.__gpu!.driver.pick(x!, y!)
        return p._tag === "Some" ? String(p.value.properties.route) : ""
      }, [target.x, target.y])
      if (id !== other) errors.push(`a stop of ${target.route} was picked while only ${other} is shown`)
    }
    await page.selectOption('select[aria-label="selected route"]', "")
  }

  await page.getByRole("button", { name: "Dark theme" }).click()
  await page.waitForTimeout(500)
  const afterTheme = await page.evaluate(() => window.__gpu!.driver.live.gpu!.stats.programs)
  say("programs after a theme switch:", JSON.stringify(afterTheme))
  if (Object.values(afterTheme).some((n) => n !== 1)) errors.push(`a theme switch rebuilt a program: ${JSON.stringify(afterTheme)}`)
  await page.selectOption('select[aria-label="instancing"]', "on")
  await page.waitForTimeout(1500)
  const afterInst = await page.evaluate(() => ({ ...window.__gpu!.driver.live.gpu!.stats }))
  const drawnInst = await within("drawn", 30_000, page.evaluate(() => window.__gpu!.driver.drawn()))
  say("instanced:", JSON.stringify(afterInst.instanced), "programs:", JSON.stringify(afterInst.programs), "drawn:", drawnInst)
  if (Object.values(afterInst.instanced).some((x) => !x)) errors.push("instancing on did not switch the layers to instanced")
  if (drawnInst < 1000) errors.push(`instanced layers drew ${drawnInst} pixels`)
  // ── 5: columns from the worker; the labels' data waits for z14 ──
  const before = await page.evaluate(() => {
    const d = window.__gpu!.driver
    return { where: d.breakdown()!.where, waiting: d.breakdown()!.waiting, inMaplibre: d.map.querySourceFeatures("stops").length }
  })
  say("columns:", before.where.join("; "), "· waiting for MapLibre:", before.waiting.join(", ") || "nothing", "· stops in MapLibre at z12:", before.inMaplibre)
  if (!before.where.some((w) => w.startsWith("stop-dots: worker"))) errors.push(`stop-dots' columns were not built in the worker: ${before.where.join("; ")}`)
  if (before.inMaplibre !== 0 || !before.waiting.includes("stops")) errors.push("MapLibre got the stops below the labels' minzoom")
  const zoomed = await within("zoom to 14.5", 60_000, page.evaluate(async () => {
    const d = window.__gpu!.driver
    await new Promise((resolve) => {
      d.map.once("idle", resolve)
      d.map.jumpTo({ zoom: 14.5 })
    })
    const fs = d.map.querySourceFeatures("stops")
    const read = ["id", ...(d.compiled().gpu?.maplibreFields?.["stops"] ?? [])].sort()
    return { handoffMs: d.breakdown()!.handoffMs, inMaplibre: fs.length, fields: fs[0] ? Object.keys(fs[0].properties).sort() : [], read }
  }))
  say("at z14.5: hand-off", zoomed.handoffMs?.toFixed(1), "ms · stops in MapLibre:", zoomed.inMaplibre, "· fields:", zoomed.fields.join(", "))
  if (zoomed.handoffMs === undefined || zoomed.inMaplibre === 0) errors.push("MapLibre did not get the stops at z14.5")
  if (zoomed.fields.join(",") !== zoomed.read.join(",")) errors.push(`MapLibre got ${zoomed.fields.join(", ")}; the labels read ${zoomed.read.join(", ")}`)
  await page.evaluate(() => window.__gpu!.driver.map.jumpTo({ zoom: 12 }))

  const log = await page.locator(".gpu-log li").allTextContents()
  say("log:", log.join(" | "))
  await page.screenshot({ path: `${shots}smoke-gpu.png` })
  await page.close()

  // ── 4: the same picture through MapLibre and through the shaders ──
  const pictures = new Map<string, string>()
  for (const t of ["maplibre", "gpu"]) {
    const p = await open(`target=${t}&instanced=off&n=5000`)
    await within("pose", 30_000, p.evaluate(() => window.__gpu!.driver.pose()))
    pictures.set(t, (await p.locator(".map canvas").first().screenshot({ path: `${shots}smoke-gpu-${t}.png` })).toString("base64"))
    await p.close()
  }
  const cmp = await browser.newPage()
  const visual = await cmp.evaluate(async ([a, b]) => {
    const pixels = async (b64: string) => {
      const img = new Image()
      img.src = `data:image/png;base64,${b64}`
      await img.decode()
      const c = new OffscreenCanvas(img.width, img.height)
      const ctx = c.getContext("2d")!
      ctx.drawImage(img, 0, 0)
      return ctx.getImageData(0, 0, img.width, img.height)
    }
    const [x, y] = [await pixels(a!), await pixels(b!)]
    // the background is the most common colour of MapLibre's picture
    const counts = new Map<number, number>()
    const key = (i: number) => (x.data[i]! << 16) | (x.data[i + 1]! << 8) | x.data[i + 2]!
    for (let i = 0; i < x.data.length; i += 4) counts.set(key(i), (counts.get(key(i)) ?? 0) + 1)
    const bg = [...counts].sort((p, q) => q[1] - p[1])[0]![0]
    let far = 0
    let drawn = 0
    for (let i = 0; i < x.data.length; i += 4) {
      const d = Math.max(Math.abs(x.data[i]! - y.data[i]!), Math.abs(x.data[i + 1]! - y.data[i + 1]!), Math.abs(x.data[i + 2]! - y.data[i + 2]!))
      if (key(i) !== bg) drawn++
      if (d > 32) far++
    }
    return { pixels: x.data.length / 4, drawnInMaplibre: drawn, differBy32: far, share: far / Math.max(1, drawn) }
  }, [pictures.get("maplibre")!, pictures.get("gpu")!])
  say("pixels, gpu vs MapLibre:", JSON.stringify(visual))
  if (visual.drawnInMaplibre < 1000) errors.push("MapLibre drew nothing to compare with")
  if (visual.share > 0.03) errors.push(`gpu and MapLibre pictures differ on ${(visual.share * 100).toFixed(2)}% of drawn pixels`)
} finally {
  clearTimeout(cap)
  await browser.close()
  await server.close()
}
if (errors.length) {
  console.error(errors.join("\n"))
  process.exit(1)
}
console.log("smoke gpu ok")
