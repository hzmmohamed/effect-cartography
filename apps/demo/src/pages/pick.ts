import * as Option from "effect/Option"
import pickTileSrc from "../../../../packages/pick/src/PickTile.ts?raw"
import rasterSrc from "../../../../packages/pick/src/Raster.ts?raw"
import serviceSrc from "../../../../packages/pick/src/PickService.ts?raw"
import { center, routeIds } from "../data.ts"
import { type Agreement, type Row, run } from "../pick/bench.ts"
import benchSrc from "../pick/bench.ts?raw"
import { createPickMap, type Impl, impls, type PickMap } from "../pick/controller.ts"
import controllerSrc from "../pick/controller.ts?raw"
import serverSrc from "../pick/server.ts?raw"
import specSrc from "../pick/spec.ts?raw"
import workerSrc from "../pick/worker.ts?raw"
import "../split/split.css"
import { files, h, ms } from "../ui/dom.ts"
import { sloc } from "../ui/highlight.ts"
import { reading } from "../pick/reading.ts"

const saved = Object.values(import.meta.glob("../generated/bench-pick.json", { eager: true, import: "default" }))[0] as
  | { generatedAt: string; userAgent: string; rows: Array<Row> }
  | undefined
interface TileRow {
  readonly stops: number
  readonly z: number
  readonly level: number
  readonly tiles: number
  readonly features: number
  readonly cutMs: number
  readonly pickMs: number
  readonly rawBytes: number
  readonly gzipBytes: number
  readonly mvtBytes: number
  readonly truncatedPx: number
  readonly palette: number
}
const savedTiles = Object.values(import.meta.glob("../generated/bench-pick-tiles.json", { eager: true, import: "default" }))[0] as
  | { generatedAt: string; env: { node: string; cpu: string }; rows: Array<TileRow> }
  | undefined

const kb = (b: number) => (b >= 1024 ? `${(b / 1024).toFixed(b >= 10_240 ? 0 : 1)} KB` : `${Math.round(b)} B`)
const q = (xs: ReadonlyArray<number>, p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]! : 0)
const µs = (x: number) => (x < 1 ? `${(x * 1000).toFixed(0)} µs` : `${ms(x)} ms`)
const label = (i: Impl) => impls.find(([k]) => k === i)?.[1] ?? i
const pct = (a: Agreement | undefined) =>
  a
    ? h("span", {}, `${((100 * (a.differ + a.onlyMaplibre + a.onlyImpl)) / Math.max(1, a.hit)).toFixed(1)}% of ${a.hit} hits`, h("br"),
      h("small", { title: a.examples.join("\n") }, `${a.differ} differ · ${a.onlyMaplibre} only MapLibre · ${a.onlyImpl} only here · ${a.nearEdge} at an edge`))
    : "—"

/** A table with a row of tab buttons choosing one slice (stop count × zoom). */
const sliced = <R>(rows: ReadonlyArray<R>, key: (r: R) => string, head: ReadonlyArray<string>, cells: (r: R) => ReadonlyArray<string | Node>) => {
  const keys = [...new Set(rows.map(key))]
  const bar = h("div", { class: "variants", role: "tablist" })
  const body = h("tbody")
  const show = (k: string) => {
    bar.querySelectorAll("button").forEach((b) => b.setAttribute("aria-selected", String(b.textContent === k)))
    body.replaceChildren(...rows.filter((r) => key(r) === k).map((r) => h("tr", {}, ...cells(r).map((c) => h("td", {}, c)))))
  }
  keys.forEach((k) => bar.append(h("button", { role: "tab", onclick: () => show(k) }, k)))
  if (keys.length) show(keys[0]!)
  return h("div", {}, bar, h("table", { class: "num" }, h("thead", {}, h("tr", {}, ...head.map((t) => h("th", {}, t)))), body))
}

const browserTable = (rows: ReadonlyArray<Row>) =>
  sliced(rows, (r) => `${r.stops.toLocaleString()} stops · z${r.zoom}`,
    ["implementation", "main thread / move (median · p95 · max)", "on reply", "pointer → highlight (median · p95)", "answered / superseded", "long tasks", "mismatch vs MapLibre", "… with a route filter", "pick tiles", "leaves the device"],
    (r) => [
      label(r.impl),
      r.error ? h("span", { class: "err-msg" }, r.error) : `${µs(r.handlerMedianMs)} · ${µs(r.handlerP95Ms)} · ${µs(r.handlerMaxMs)}`,
      r.impl === "maplibre" ? "(in the handler)" : µs(r.replyMedianMs),
      `${ms(r.latencyMedianMs)} · ${ms(r.latencyP95Ms)} ms`,
      `${r.completed} / ${r.superseded} of ${r.moves}`,
      String(r.longTasks),
      r.impl === "maplibre" ? "(reference)" : pct(r.agreement),
      r.impl === "maplibre" ? "—" : pct(r.agreementFiltered),
      r.tiles ? h("span", {}, `${r.tiles} × ${kb(r.tileBytesMean)}`, h("br"), h("small", {}, `make ${ms(r.tileMakeMedianMs)} ms · decode ${ms(r.tileDecodeMedianMs)} ms`)) : "—",
      r.egress
    ])

const tileTable = (rows: ReadonlyArray<TileRow>) =>
  sliced(rows, (r) => `${r.stops.toLocaleString()} stops`,
    ["level", "features / tile", "vector tile (cut)", "pick tile (rasterize + encode)", "pick tile, gzip", "before gzip", "palette entries", "pixels truncated"],
    (r) => [String(r.level), String(Math.round(r.features)), `${kb(r.mvtBytes)} · ${ms(r.cutMs)} ms`, `${ms(r.pickMs)} ms`, kb(r.gzipBytes), kb(r.rawBytes), String(Math.round(r.palette)), String(Math.round(r.truncatedPx))])

export const pickPage = () => {
  const state = { impl: "tiles-local" as Impl, dataset: 50_000, route: null as string | null }
  const mapEl = h("div", { class: "map map-tall" })
  const log = h("div", { class: "log" }, "—")
  const out = {
    hovered: h("dd"), handler: h("dd"), reply: h("dd"), latency: h("dd"), superseded: h("dd"),
    tiles: h("dd"), egress: h("dd")
  }
  let m: PickMap | undefined

  const readouts = () => {
    if (!m) return
    const r = m.readings
    out.hovered.textContent = Option.match(m.hover.current, {
      onNone: () => "nothing",
      onSome: (p) => `${p.layer} · ${String(p.id)}${p.properties.route ? ` · route ${String(p.properties.route)}` : ""}`
    })
    out.handler.textContent = r.handlerMs.length ? `${µs(q(r.handlerMs, 0.5))} median · ${µs(q(r.handlerMs, 0.95))} p95 (${r.moves} moves)` : "move the pointer over the map"
    out.reply.textContent = m.impl === "maplibre" ? "none: the answer is synchronous" : r.replyMs.length ? `${µs(q(r.replyMs, 0.5))} median per highlight change` : "—"
    out.latency.textContent = r.latencyMs.length ? `${ms(q(r.latencyMs, 0.5))} ms median · ${ms(q(r.latencyMs, 0.95))} ms p95` : "—"
    out.superseded.textContent = `${m.hover.superseded} of ${r.moves}`
    const t = r.tiles
    out.tiles.textContent = m.impl === "tiles-local" || m.impl === "tiles-http"
      ? t.length ? `${t.length} tiles · ${kb(t.reduce((s, x) => s + x.bytes, 0) / t.length)} mean (gzip) · ${ms(q(t.map((x) => x.loadMs), 0.5))} ms to ${m.impl === "tiles-local" ? "make" : "fetch"}` : "loading…"
      : "none: this implementation doesn't use them"
    out.egress.textContent = m.service.egress
  }
  setInterval(readouts, 250)

  let generation = 0
  const rebuild = async () => {
    const mine = ++generation
    const camera = m ? { center: m.map.getCenter().toArray() as [number, number], zoom: m.map.getZoom() } : { center: [center[0], center[1]] as [number, number], zoom: 14.3 }
    m?.dispose()
    m = undefined
    log.replaceChildren(`Indexing ${state.dataset.toLocaleString()} stops…`)
    const t0 = performance.now()
    const next = await createPickMap(mapEl, { ...camera, fadeDuration: 0 }, { impl: state.impl, dataset: state.dataset }).catch((e: unknown) => {
      log.replaceChildren(h("strong", {}, "Failed: "), String(e))
      return undefined
    })
    if (!next) return
    if (mine !== generation) return next.dispose()
    m = next
    ;(window as any).__pick = m // for scripts/smoke-pick.ts
    next.map.once("load", () => {
      if (state.route) next.selectRoute(state.route)
      next.map.once("idle", () => log.replaceChildren(h("strong", {}, `${ms(performance.now() - t0)} ms`), " to the first idle · hover a stop (zoom past 13) or a route"))
    })
  }

  const select = (options: ReadonlyArray<readonly [string, string]>, value: string, onchange: (v: string) => void, title: string) =>
    h("select", { title, onchange: (e) => onchange((e.target as HTMLSelectElement).value) },
      ...options.map(([v, l]) => h("option", { value: v, selected: v === value }, l)))

  const controls = h("div", { class: "controls" },
    select(impls, state.impl, (v) => ((state.impl = v as Impl), void rebuild()), "How the feature under the pointer is found"),
    select([["10000", "10,000 stops"], ["50000", "50,000 stops"], ["500000", "500,000 stops"]], String(state.dataset), (v) => ((state.dataset = Number(v)), void rebuild()), "Data size"),
    select([["", "All routes"], ...routeIds.map((r) => [r, `Only ${r}`] as const)], "", (v) => {
      state.route = v || null
      m?.selectRoute(state.route)
    }, "App state: hides the other routes' stops (they stay in the tiles)"),
    h("span", { class: "hint" }, "Filter a route, then hover where its stops cross another route: hidden stops are skipped."))

  const results = h("div")
  const status = h("span", { class: "muted" })
  const stage = h("div", { class: "stage" })
  // ?bench=pick&quick: one case, two implementations (for working on the benchmark itself)
  const quick = new URLSearchParams(location.search).has("quick")
  const go = async (auto: boolean) => {
    btn.disabled = true
    generation++
    m?.dispose()
    m = undefined
    const rows = await run({
      cases: auto
        ? quick ? [{ stops: 50_000, zoom: 14.3 }] : [{ stops: 50_000, zoom: 14.3 }, { stops: 50_000, zoom: 12.6 }, { stops: 500_000, zoom: 14.3 }]
        : [{ stops: state.dataset, zoom: 14.3 }],
      ...(quick ? { impls: ["tiles-local", "server"] as const } : {}),
      points: auto ? 1000 : 400,
      moves: 120,
      stage,
      onProgress: (msg) => {
        status.textContent = `Running: ${msg}…`
        console.log(`[pick-bench] ${msg}`) // scripts/browser-bench-pick.ts prints these
      }
    }).catch((e: unknown) => {
      ;(window as any).__pickBench = { error: String(e) }
      status.textContent = `Failed: ${String(e)}`
      btn.disabled = false
      throw e
    })
    status.textContent = "Done."
    results.replaceChildren(h("p", { class: "muted" }, `This browser, ${new Date().toLocaleTimeString()}.`), browserTable(rows))
    ;(window as any).__pickBench = { generatedAt: new Date().toISOString(), userAgent: navigator.userAgent, rows }
    btn.disabled = false
    void rebuild()
  }
  const btn = h("button", { onclick: () => go(false) }, "Run in this browser")

  const root = h("div", { class: "page" },
    h("div", { class: "intro" },
      h("h2", {}, "Pick: what is under the pointer"),
      h("p", {}, "One PickService, four implementations. MapLibre's queryRenderedFeatures runs on the main thread and its cost grows with the features near the pointer. Pick tiles are id rasters made where the tiles are made: a worker keeps them, and a pointer move costs the main thread one postMessage. A server index answers single picks for data too big to ship, at one round trip per pointer position. Every implementation skips features the route filter hides (they stay in the tiles; only their opacity is 0) and finds the one beneath.")),
    controls,
    h("div", { class: "split-layout" },
      h("div", {}, mapEl, log),
      h("dl", { class: "readouts" },
        h("dt", {}, "Under the pointer"), out.hovered,
        h("dt", {}, "Main thread per pointer move (handler + synchronous work)"), out.handler,
        h("dt", {}, "Main thread when the answer arrives (highlight)"), out.reply,
        h("dt", {}, "Pointer → highlight"), out.latency,
        h("dt", {}, "Picks superseded by a newer move"), out.superseded,
        h("dt", {}, "Pick tiles"), out.tiles,
        h("dt", {}, "What leaves the device"), out.egress)),
    h("h3", {}, "The code"),
    files([
      { name: "pick/controller.ts", src: controllerSrc, note: `${sloc(controllerSrc)} loc` },
      { name: "pick/spec.ts", src: specSrc, note: `${sloc(specSrc)} loc` },
      { name: "pick/worker.ts", src: workerSrc, note: `${sloc(workerSrc)} loc` },
      { name: "pick/server.ts", src: serverSrc, note: `${sloc(serverSrc)} loc` },
      { name: "@stagemap/pick PickService.ts", src: serviceSrc, note: `${sloc(serviceSrc)} loc` },
      { name: "@stagemap/pick PickTile.ts", src: pickTileSrc, note: `${sloc(pickTileSrc)} loc` },
      { name: "@stagemap/pick Raster.ts", src: rasterSrc, note: `${sloc(rasterSrc)} loc` },
      { name: "pick/bench.ts", src: benchSrc, note: `${sloc(benchSrc)} loc` }
    ]),
    h("h3", {}, "How pick tiles work"),
    h("ul", { class: "notes" },
      h("li", {}, h("strong", {}, "Made from the drawn tiles. "), "The pick tile maker asks the same TileService for the vector tiles the map draws (pre-styled here), so clusters and geometry match. The radius and width come from the style the map draws: for pre-styled tiles that is the client half of the split style, so the radius reads the baked ", h("code", {}, "__p_stop-dots_circle-radius"), " times the zoom curve."),
      h("li", {}, h("strong", {}, "Resolution and tolerance. "), "One raster pixel per screen pixel at quarter zoom levels (512 px across at z, 861 at z + ¾). The pointer's zoom is rounded to the nearest quarter within its integer zoom, so positions are exact to about half a pixel, and a radius is evaluated up to ⅛ zoom away from the map's (about ±9%: under 1 px for these stops)."),
      h("li", {}, h("strong", {}, "Overlaps. "), "Each pixel keeps up to 4 candidates, topmost first, as a palette entry. A feature hidden by state is skipped at lookup, revealing the next. Deeper stacks drop their bottom features; those pixels are counted as truncated."),
      h("li", {}, h("strong", {}, "Encoding. "), "Distinct stacks form a palette; pixels are run-length encoded as (run, palette index) varints after a JSON header (feature ids and the columns visibility reads), then gzipped with CompressionStream."),
      h("li", {}, h("strong", {}, "Cache key. "), h("code", {}, "pick/<spec hash>/<tier>/<dataset>/<z>/<x>/<y>@<level>"), ". Visibility that reads state is evaluated at lookup, so a tile never depends on a user: the server sends it as ", h("code", {}, "public, immutable"), " with the key as its ETag.")),
    h("h3", {}, "Measured: pick tiles (Node)"),
    savedTiles
      ? h("div", {}, h("p", { class: "muted" }, `Node ${savedTiles.env.node} · ${savedTiles.env.cpu} · ${new Date(savedTiles.generatedAt).toLocaleString()} · the 3×3 tiles around the centre, pre-styled tier · pnpm bench:pick-tiles.`), tileTable(savedTiles.rows))
      : h("p", { class: "muted" }, "No recording yet: run pnpm bench:pick-tiles."),
    h("h3", {}, "Measured: hover (headless Chromium)"),
    saved
      ? h("div", {}, h("p", { class: "muted" }, `Recorded ${new Date(saved.generatedAt).toLocaleString()} with pnpm bench:pick (software WebGL, 120 synthetic pointer moves 16 ms apart, 1,000 random points per agreement check; main-thread times are measured around the handler itself, not to idle).`), browserTable(saved.rows))
      : h("p", { class: "muted" }, "No recording yet: run pnpm bench:pick."),
    h("div", { class: "reading" }, ...reading()),
    h("h3", {}, "Run it here"),
    h("p", {}, btn, " ", status, h("br"), h("small", { class: "muted" }, "The current data size at z14.3, every implementation. The server implementations need the dev server.")),
    results,
    stage)

  return {
    root,
    mount: () => {
      if (new URLSearchParams(location.search).get("bench") === "pick") void go(true)
      else void rebuild()
    }
  }
}
