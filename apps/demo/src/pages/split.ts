import { center, routeIds } from "../data.ts"
import type { ThemeName } from "../examples/palettes.ts"
import tilesBench from "../generated/bench-tiles.json"
import { run, type Row } from "../split/bench.ts"
import benchSrc from "../split/bench.ts?raw"
import catalogSrc from "../split/catalog.ts?raw"
import { clientCost, createSplitMap, type Placement, type SplitMap, type Tier, warm } from "../split/controller.ts"
import controllerSrc from "../split/controller.ts?raw"
import { onServer } from "../split/style.ts"
import styleSrc from "../split/style.ts?raw"
import workerSrc from "../split/worker.ts?raw"
import "../split/split.css"
import { files, h, ms } from "../ui/dom.ts"
import { sloc } from "../ui/highlight.ts"

const saved = Object.values(import.meta.glob("../generated/bench-split.json", { eager: true, import: "default" }))[0] as
  | { generatedAt: string; userAgent: string; rows: Array<Row> }
  | undefined

const placements: ReadonlyArray<readonly [Placement, string]> = ([
  ["main", "Main thread"],
  ["worker", "Web Worker"],
  ["http", "HTTP server (Vite dev)"],
  ["geojson", "Baseline: GeoJSON in MapLibre"]
] as const).filter(([p]) => import.meta.env.DEV || p !== "http") // a static build has no tile server
const tierLabels: ReadonlyArray<readonly [Tier, string]> = [
  ["raw", "Raw: fields as-is"],
  ["derived", "Derived: + derivations, clusters"],
  ["prestyled", "Pre-styled: + baked style"]
]
const kb = (b: number) => (b >= 1024 ? `${(b / 1024).toFixed(b >= 10_240 ? 0 : 1)} KB` : `${b} B`)
const median = (xs: ReadonlyArray<number>) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : 0)
const mean = (xs: ReadonlyArray<number>) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

/** A table with a row of tab buttons choosing one slice (e.g. stop count × zoom). */
const sliced = <R>(rows: ReadonlyArray<R>, key: (r: R) => string, head: ReadonlyArray<string>, cells: (r: R) => ReadonlyArray<string | Node>) => {
  const keys = [...new Set(rows.map(key))]
  const bar = h("div", { class: "variants", role: "tablist" })
  const body = h("tbody")
  const show = (k: string) => {
    bar.querySelectorAll("button").forEach((b) => b.setAttribute("aria-selected", String(b.textContent === k)))
    body.replaceChildren(...rows.filter((r) => key(r) === k).map((r) => h("tr", {}, ...cells(r).map((c) => h("td", {}, c)))))
  }
  keys.forEach((k) => bar.append(h("button", { role: "tab", onclick: () => show(k) }, k)))
  if (keys.length) show(keys[keys.length - 1]!)
  return h("div", {}, bar, h("table", { class: "num" }, h("thead", {}, h("tr", {}, ...head.map((t) => h("th", {}, t)))), body))
}

const browserTable = (rows: ReadonlyArray<Row>) =>
  sliced(rows, (r) => `${r.stops.toLocaleString()} stops · z${r.zoom}`,
    ["placement", "tier", "initial load", "jump (median / p90)", "tile round trip", "bytes / tile", "client derive", "theme switch", "per-feature nodes"],
    (r) => [
      placements.find(([p]) => p === r.placement)?.[1] ?? r.placement,
      r.tier,
      `${ms(r.loadMs)} ms`,
      `${ms(r.panMedianMs)} / ${ms(r.panP90Ms)} ms`,
      r.placement === "geojson" ? "—" : `${ms(r.tileMedianMs)} ms`,
      r.placement === "geojson" ? "—" : kb(r.bytesPerTile),
      r.tier === "raw" ? `${ms(r.clientMedianMs)} ms` : "—",
      h("span", {}, `${ms(r.themeMs)} ms`, h("br"), h("small", {}, `${r.themeRefetches} tiles refetched`)),
      r.error ? h("span", { class: "err-msg" }, r.error) : String(r.perFeatureNodes)
    ])

const nodeTable = () =>
  sliced(tilesBench.rows, (r) => `${r.stops.toLocaleString()} stops · z${r.z}`,
    ["tier", "index build", "cut + encode / tile", "bytes / tile", "features / tile", "client derive / tile (raw)"],
    (r) => [r.tier, `${ms(r.indexMs)} ms`, `${r.cutMsMean.toFixed(2)} ms`, kb(r.bytesPerTile), String(r.featuresPerTile), r.tier === "raw" ? `${r.clientMsPerTile.toFixed(2)} ms` : "—"])

export const splitPage = () => {
  const state = { placement: "worker" as Placement, tier: "prestyled" as Tier, dataset: 10_000, theme: "light" as ThemeName, route: null as string | null }
  const mapEl = h("div", { class: "map map-tall" })
  const log = h("div", { class: "log" }, "—")
  const out = {
    tiles: h("dd"), bytes: h("dd"), latency: h("dd"), made: h("dd"), client: h("dd"),
    style: h("dd"), nodes: h("dd"), baked: h("dd")
  }
  let m: SplitMap | undefined
  let action: { name: string; t0: number } | undefined

  const readouts = () => {
    if (!m) return
    const ok = m.tiles.filter((t) => t.outcome === "ok")
    const aborted = m.tiles.length - ok.length
    const tiled = m.config.placement !== "geojson"
    out.tiles.textContent = tiled ? `${ok.length}${aborted ? ` (+${aborted} aborted)` : ""}` : "inside MapLibre (not visible here)"
    out.bytes.textContent = tiled && ok.length ? kb(Math.round(mean(ok.map((t) => t.bytes)))) : "—"
    out.latency.textContent = tiled && ok.length ? `${ms(median(ok.map((t) => t.ms)))} ms median` : "—"
    out.made.textContent = tiled && ok.length ? `${ms(median(ok.map((t) => t.madeMs)))} ms median` : "—"
    out.client.textContent = m.config.tier === "raw" && tiled && ok.length ? `${ms(median(ok.map((t) => t.clientMs)))} ms median, main thread` : "none"
    const cost = clientCost(m.config)
    out.style.textContent = kb(cost.bytes)
    out.nodes.textContent = `${cost.nodes} (${cost.perFeatureNodes} per feature)`
    out.baked.textContent = m.config.tier === "prestyled" && tiled
      ? `${onServer.plan.sources.stops!.bake.length + (onServer.plan.sources["stop-clusters"]?.bake.length ?? 0)} properties`
      : "none"
  }

  /** Reset the tile counters, run `act`, and report the time to idle. */
  const timeAction = (name: string, act: () => void) => {
    if (!m) return
    m.resetTiles()
    action = { name, t0: performance.now() }
    act()
    m.map.triggerRepaint()
  }

  let generation = 0
  const rebuild = async () => {
    const mine = ++generation
    const camera = m ? { center: m.map.getCenter().toArray() as [number, number], zoom: m.map.getZoom() } : { center: [center[0], center[1]] as [number, number], zoom: 12 }
    log.replaceChildren("Indexing…")
    const warmMs = await warm(state.placement, state.dataset, state.tier).catch((e) => {
      log.replaceChildren(h("strong", {}, "Failed: "), String(e))
      return NaN
    })
    if (mine !== generation) return // a later change superseded this one
    m?.dispose()
    const t0 = performance.now()
    m = createSplitMap(mapEl, { ...camera }, { placement: state.placement, tier: state.tier, dataset: state.dataset, theme: state.theme })
    ;(window as any).__split = m // for scripts/smoke-split.ts
    action = { name: `Load${Number.isNaN(warmMs) ? "" : ` (index ${ms(warmMs)} ms, before)`}`, t0 }
    m.map.on("idle", () => {
      readouts()
      if (action) {
        log.replaceChildren(h("strong", {}, `${ms(performance.now() - action.t0)} ms`), ` to idle · ${action.name} ${(m?.map.getZoom() ?? 0) >= 14 ? "(includes the 300 ms label fade)" : ""}`)
        action = undefined
      }
    })
    m.map.on("moveend", () => timeAction("Move", () => {}))
    if (state.route) m.map.once("load", () => m!.selectRoute(state.route))
    clientView.refresh()
  }

  const select = (options: ReadonlyArray<readonly [string, string]>, value: string, onchange: (v: string) => void, title: string) =>
    h("select", { title, onchange: (e) => onchange((e.target as HTMLSelectElement).value) },
      ...options.map(([v, l]) => h("option", { value: v, selected: v === value }, l)))

  const themeBtn = h("button", {
    onclick: () => {
      state.theme = state.theme === "light" ? "dark" : "light"
      themeBtn.setAttribute("aria-pressed", String(state.theme === "dark"))
      timeAction(`Theme → ${state.theme}: the tiles stay, only colours change`, () => m!.setTheme(state.theme))
      clientView.refresh()
    }
  }, "Dark theme")

  const tierSel = select(tierLabels, state.tier, (v) => ((state.tier = v as Tier), void rebuild()), "How much the tile maker does")
  const controls = h("div", { class: "controls" },
    select(placements, state.placement, (v) => {
      state.placement = v as Placement
      tierSel.disabled = state.placement === "geojson" // the baseline has no tile maker
      void rebuild()
    }, "Where tiles are made"),
    tierSel,
    select([["10000", "10,000 stops"], ["50000", "50,000 stops"]], String(state.dataset), (v) => ((state.dataset = Number(v)), void rebuild()), "Data size"),
    themeBtn,
    select([["", "All routes"], ...routeIds.map((r) => [r, r] as const)], "", (v) => {
      state.route = v || null
      timeAction("Route filter (global-state, client side)", () => m!.selectRoute(state.route))
    }, "App state: stays on the client"),
    h("span", { class: "hint" }, "Zoom past 13 to see single stops; hover one."))

  const clientView = files([
    { name: "client style JSON", src: () => (m ? JSON.stringify(m.spec(), null, 2) : "") },
    { name: "server plan (prestyled)", src: () => JSON.stringify(onServer.plan, null, 2) }
  ])

  const results = h("div")
  const status = h("span", { class: "muted" })
  const stage = h("div", { class: "stage" })
  const go = async (auto: boolean) => {
    btn.disabled = true
    m?.dispose()
    m = undefined
    const rows = await run({
      // 10k at a clustered and a point zoom; 50k at the point zoom, where the tiers differ most
      cases: auto ? [{ stops: 10_000, zoom: 12 }, { stops: 10_000, zoom: 14 }, { stops: 50_000, zoom: 14 }] : [{ stops: 10_000, zoom: 12 }, { stops: 10_000, zoom: 14 }],
      rounds: 5,
      stage,
      onProgress: (msg) => {
        status.textContent = `Running: ${msg}…`
        console.log(`[split-bench] ${msg}`) // scripts/browser-bench-split.ts prints these
      }
    }).catch((e: unknown) => {
      ;(window as any).__splitBench = { error: String(e) } // let scripts/browser-bench-split.ts stop
      status.textContent = `Failed: ${String(e)}`
      btn.disabled = false
      throw e
    })
    status.textContent = "Done."
    results.replaceChildren(h("p", { class: "muted" }, `This browser, ${new Date().toLocaleTimeString()}.`), browserTable(rows))
    ;(window as any).__splitBench = { generatedAt: new Date().toISOString(), userAgent: navigator.userAgent, rows }
    btn.disabled = false
    void rebuild()
  }
  const btn = h("button", { onclick: () => go(false) }, "Run in this browser")

  const nb = tilesBench
  const root = h("div", { class: "page" },
    h("div", { class: "intro" },
      h("h2", {}, "Split: style work where the tiles are made"),
      h("p", {}, "The same transit style, with stop clusters, drawn from vector tiles that one Effect service makes on the main thread, in a Web Worker, or on a server. The tier sets how much the tile maker does: raw fields only, plus derivations and clusters, or plus every part of the style that depends only on the feature. Zoom, app state (the route filter), hover status and the theme always stay on the client.")),
    controls,
    h("div", { class: "split-layout" },
      h("div", {}, mapEl, log),
      h("dl", { class: "readouts" },
        h("dt", {}, "Tiles since the last action"), out.tiles,
        h("dt", {}, "Bytes per tile"), out.bytes,
        h("dt", {}, "Tile latency (request → MapLibre)"), out.latency,
        h("dt", {}, "Time to cut + encode, where made"), out.made,
        h("dt", {}, "Client-side derivation (raw tier)"), out.client,
        h("dt", {}, "Client style JSON"), out.style,
        h("dt", {}, "Expression operators the client evaluates"), out.nodes,
        h("dt", {}, "Baked into tiles"), out.baked)),
    h("h3", {}, "The code"),
    files([
      { name: "split/style.ts", src: styleSrc, note: `${sloc(styleSrc)} loc` },
      { name: "split/controller.ts", src: controllerSrc, note: `${sloc(controllerSrc)} loc` },
      { name: "split/catalog.ts", src: catalogSrc, note: `${sloc(catalogSrc)} loc` },
      { name: "split/worker.ts", src: workerSrc, note: `${sloc(workerSrc)} loc` },
      { name: "split/bench.ts", src: benchSrc, note: `${sloc(benchSrc)} loc` }
    ]),
    h("details", {}, h("summary", {}, "What the split compiler produced"), clientView),
    h("h3", {}, "How the cut works"),
    h("ul", { class: "notes" },
      h("li", {}, "A subtree that reads only feature fields and named derivations is evaluated per feature where tiles are made and stored as ", h("code", {}, "__p_<layer>_<property>"), ". Identical subtrees share one property."),
      h("li", {}, "A theme token is baked as its name (", h("code", {}, "\"@warning\""), "); the client maps names to colours with a ", h("code", {}, "match"), " the compiler folds per theme. Colour maths on a token (", h("code", {}, "darken(accent, 0.35)"), ") becomes one name too, and is folded on the client. So switching theme recompiles the client style and refetches no tiles."),
      h("li", {}, "Zoom stays on the client even when integral: a z12 tile is drawn from z12 to z13 and overzoomed past 14."),
      h("li", {}, "Derivations cross the process boundary by name (", h("code", {}, "Derivation.named"), "); a closure derivation is a compile error for a server plan.")),
    h("h3", {}, "Measured: tile maker (Node)"),
    h("p", { class: "muted" }, `Node ${nb.env.node} · ${nb.env.cpu} · ${new Date(nb.generatedAt).toLocaleString()} · the 3×3 tiles around the centre · split compile ${(nb.splitMs * 1000).toFixed(0)} µs · plan ${kb(nb.planBytes)} of JSON · pnpm bench:tiles.`),
    nodeTable(),
    h("h3", {}, "Measured: time to idle (headless Chromium)"),
    saved
      ? h("div", {}, h("p", { class: "muted" }, `Recorded ${new Date(saved.generatedAt).toLocaleString()} with pnpm bench:split (software WebGL: compare rows, not absolute numbers; times are quantised to ~16.7 ms frames). Initial load is measured after the tile index is built. Benchmarks set fadeDuration: 0 so MapLibre reaches idle without its 300 ms label fade; that also makes it re-place every label on every frame, so rows at z14 and above include label work a production map (default fade) doesn't repeat per frame.`), browserTable(saved.rows))
      : h("p", { class: "muted" }, "No recording yet: run pnpm bench:split."),
    h("div", { class: "reading" }, ...reading()),
    h("h3", {}, "Run it here"),
    h("p", {}, btn, " ", status, h("br"), h("small", { class: "muted" }, "10,000 stops at z12 and z14, every placement and tier. The HTTP placement needs the dev server.")),
    results,
    stage)

  return {
    root,
    mount: () => {
      if (new URLSearchParams(location.search).get("bench") === "split") void go(true)
      else void rebuild()
    }
  }
}

/** The reading of the recorded numbers (bench-split.json, bench-tiles.json); kept next to the tables. */
const reading = () => [
  h("h3", {}, "Reading the numbers"),
  h("ul", {},
    h("li", {}, h("strong", {}, "Clustering where tiles are made is the big win. "), "At 10k stops and z12, a raw tile averages 31 KB in the viewport against 0.8 KB with clusters, and initial load drops from about 190 ms to about 110 ms in every placement. In Node at 50k stops, a raw z10 tile is 340 KB and takes 20 ms of client-side derivation; a clustered one is 0.2 KB."),
    h("li", {}, h("strong", {}, "Pre-styling saves bytes, and only a little time. "), "At z14 (no clusters, same features in every tier) pre-styled tiles are about 40% smaller than derived ones (19 KB vs 32 KB in the browser at 50k; 69 KB vs 112 KB per central tile in Node), because unread fields are dropped and baked values are short. Time to idle improves by 10–15% at 50k (170 vs 203 ms on the main thread, 184 vs 214 ms in the worker) and is within a frame at 10k."),
    h("li", {}, h("strong", {}, "Where pre-styling loses: "), "the client style is slightly bigger (the theme-name tables: 2.9 KB vs 2.7 KB), and the client still evaluates 60 per-feature operators against 73, because zoom, state, status and the name→colour tables stay there. Baking does not make MapLibre's per-feature work disappear; it removes the derivation and the arithmetic."),
    h("li", {}, h("strong", {}, "Placement barely shows in time to idle here. "), "The worker adds about 1–12 ms per tile (message and transfer) and the dev server 4–17 ms over loopback, but MapLibre's own tile parsing dominates, so load and jump times differ by about a frame. The main thread is fastest per tile because cutting is cheap (under 1 ms per tile for derived and pre-styled tiles), but raw tiles at low zoom cost 7–8 ms to cut and 20 ms to derive per tile at 50k: that is where the main thread would stutter."),
    h("li", {}, h("strong", {}, "Versus the GeoJSON baseline: "), "the first load is 2–3× slower with GeoJSON (488 ms at 10k z12, 590 ms at 50k), because MapLibre parses and indexes the whole dataset before drawing. Our numbers exclude the index build (done once per dataset, up to 80 ms at 50k in Node). A theme switch costs 83–100 ms with GeoJSON and about 33 ms with tiles."),
    h("li", {}, h("strong", {}, "Theme switches refetched no tiles "), "in any tiered run: baked values are theme names, so the tiles stay valid."),
    h("li", {}, h("strong", {}, "Caveats: "), "software WebGL, frame-quantised times (17/33/50 ms), five jumps per row, one machine, and a local dev server with no network latency or compression. Treat differences under one frame as noise."))
]
