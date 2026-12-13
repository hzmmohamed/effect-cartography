import { Xyz } from "@stagemap/tiles"
import * as Effect from "effect/Effect"
import assetsSrc from "../backends/assets.ts?raw"
import { type Manifest, manifestUrl, tilejsonUrl, version } from "../backends/assets.ts"
import { load, prepare, run, type Row, warmUp } from "../backends/bench.ts"
import { reads as cogpReads } from "../backends/cogp.ts"
import benchSrc from "../backends/bench.ts?raw"
import { type BackendMap, clearCache, createBackendMap, networkBytes, use } from "../backends/controller.ts"
import controllerSrc from "../backends/controller.ts?raw"
import generatedSrc from "../backends/generated/remote-sources.ts?raw"
import { type Primary, tierFor } from "../backends/pipeline.ts"
import pipelineSrc from "../backends/pipeline.ts?raw"
import remoteStyleSrc from "../backends/remote-style.ts?raw"
import { center } from "../data.ts"
import type { ThemeName } from "../examples/palettes.ts"
import "../split/split.css"
import { files, h, ms } from "../ui/dom.ts"
import { sloc } from "../ui/highlight.ts"

const saved = Object.values(import.meta.glob("../generated/bench-backends.json", { eager: true, import: "default" }))[0] as
  | { generatedAt: string; userAgent: string; rows: Array<Row> }
  | undefined

const primaries: ReadonlyArray<readonly [Primary, string]> = ([
  ["pmtiles", "PMTiles: pre-styled, static file"],
  ["flatgeobuf", "FlatGeobuf: raw features, tiled in the page"],
  ["cogp", "COGP: columnar GeoParquet, read as the style asks, tiled in the page"],
  ["xyz", "XYZ via TileJSON: someone else's server (raw)"],
  ["live", "Live tile server (/tiles)"]
] as const).filter(([p]) => import.meta.env.DEV || (p !== "xyz" && p !== "live")) // a static build has no servers
const label = (p: Primary) => primaries.find(([k]) => k === p)?.[1].split(":")[0] ?? p
const kb = (b: number) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : b >= 1024 ? `${(b / 1024).toFixed(b >= 10_240 ? 0 : 1)} KB` : `${b} B`)
const median = (xs: ReadonlyArray<number>) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : 0)

const benchTable = (rows: ReadonlyArray<Row>) => {
  const keys = [...new Set(rows.map((r) => `${r.stops.toLocaleString()} stops · z${r.zoom}`))]
  const bar = h("div", { class: "variants", role: "tablist" })
  const body = h("tbody")
  const show = (k: string) => {
    bar.querySelectorAll("button").forEach((b) => b.setAttribute("aria-selected", String(b.textContent === k)))
    body.replaceChildren(...rows.filter((r) => `${r.stops.toLocaleString()} stops · z${r.zoom}` === k).map((r) =>
      h("tr", {},
        h("td", {}, label(r.primary)),
        h("td", {}, r.phase),
        h("td", {}, r.error ? h("span", { class: "err-msg" }, r.error) : `${ms(r.loadMs)} ms`),
        h("td", {}, `${kb(r.bytes)} · ${r.requests} req`),
        h("td", {}, `${r.tiles} (${r.hits} cached)`),
        h("td", {}, `${ms(r.tileMedianMs)} ms`),
        h("td", {}, Object.entries(r.servedBy).map(([k, n]) => `${k} ${n}`).join(", ") || "—"))
    ))
  }
  keys.forEach((k) => bar.append(h("button", { role: "tab", onclick: () => show(k) }, k)))
  if (keys.length) show(keys[0]!)
  return h("div", {}, bar, h("table", { class: "num" },
    h("thead", {}, h("tr", {}, ...["backend", "cache", "time to idle", "network", "tiles", "tile (median)", "made by"].map((t) => h("th", {}, t)))),
    body))
}

export const backendsPage = () => {
  const state = { primary: "pmtiles" as Primary, dataset: 10_000, cache: true, outage: false, theme: "light" as ThemeName }
  const mapEl = h("div", { class: "map map-tall" })
  const log = h("div", { class: "log" }, "—")
  const out = { tier: h("dd"), tiles: h("dd"), servedBy: h("dd"), cache: h("dd"), fallback: h("dd"), net: h("dd"), latency: h("dd"), cogp: h("dd") }
  let m: BackendMap | undefined
  let action: { name: string; t0: number } | undefined

  const readouts = () => {
    if (!m || !action && !m.tiles.length) return
    const ok = m.tiles.filter((t) => t.ok)
    const aborted = m.tiles.filter((t) => t.error === "aborted").length
    const failed = m.tiles.filter((t) => !t.ok && t.error !== "aborted")
    out.tier.textContent = `${tierFor(m.config.primary)} (style version ${version})`
    out.tiles.textContent = `${ok.length}${aborted ? ` · ${aborted} aborted` : ""}${failed.length ? ` · ${failed.length} failed` : ""}`
    const by: Record<string, number> = {}
    for (const t of ok) by[t.servedBy!] = (by[t.servedBy!] ?? 0) + 1
    out.servedBy.textContent = Object.entries(by).map(([k, n]) => `${k}: ${n}`).join(" · ") || "—"
    const hits = ok.filter((t) => t.cache === "hit").length
    out.cache.textContent = state.cache ? `${hits} hits, ${ok.length - hits} misses` : "off"
    const fell = ok.filter((t) => t.fellBack.length)
    const retries = ok.reduce((s, t) => s + Math.max(0, t.attempts - 1), 0)
    const shared = ok.filter((t) => t.shared).length
    out.fallback.textContent = fell.length
      ? `${fell.length} tiles fell back (${fell[0]!.fellBack[0]})`
      : `none${retries ? ` · ${retries} retries` : ""}${shared ? ` · ${shared} shared in flight` : ""}`
    const net = networkBytes(action?.t0 ?? since)
    out.net.textContent = `${kb(net.bytes)} in ${net.requests} requests`
    out.latency.textContent = ok.length ? `${ms(median(ok.map((t) => t.ms)))} ms median` : "—"
    // what the style asked the COGP file for, per tileset (the latest read of each)
    const last = new Map(cogpReads.filter((r) => r.request.dataset === String(state.dataset)).map((r) => [r.request.source, r]))
    out.cogp.textContent = m.config.primary !== "cogp" || !last.size ? "— (pick COGP)" : [...last.values()].map((r) =>
      `${r.request.source} z${r.request.z}: level ${r.level + 1}/${r.levels}, ${r.columns.filter((c) => c !== "geometry").length} columns, ${r.rows} rows read`).join(" · ")
  }

  let since = 0
  const timeAction = (name: string, act: () => void) => {
    if (!m) return
    m.resetTiles()
    since = performance.now()
    action = { name, t0: since }
    act()
    m.map.triggerRepaint()
  }

  let generation = 0
  const rebuild = (why = "Load") => {
    const mine = ++generation
    const camera = m ? { center: m.map.getCenter().toArray() as [number, number], zoom: m.map.getZoom() } : { center: [center[0], center[1]] as [number, number], zoom: 13 }
    m?.dispose()
    use({ primary: state.primary, cache: state.cache, outage: () => state.outage })
    since = performance.now()
    action = { name: why, t0: since }
    m = createBackendMap(mapEl, { ...camera }, { primary: state.primary, dataset: state.dataset, theme: state.theme })
    ;(window as any).__backends = m // for scripts/smoke-backends.ts
    m.map.on("idle", () => {
      if (mine !== generation) return
      readouts()
      if (action) {
        log.replaceChildren(h("strong", {}, `${ms(performance.now() - action.t0)} ms`), ` to idle · ${action.name} ${(m?.map.getZoom() ?? 0) >= 14 ? "(includes the 300 ms label fade)" : ""}`)
        action = undefined
      }
    })
    m.map.on("moveend", () => timeAction("Move", () => {}))
  }

  const select = (options: ReadonlyArray<readonly [string, string]>, value: string, onchange: (v: string) => void, title: string) =>
    h("select", { title, onchange: (e) => onchange((e.target as HTMLSelectElement).value) },
      ...options.map(([v, l]) => h("option", { value: v, selected: v === value }, l)))
  const toggle = (text: string, pressed: boolean, onclick: (on: boolean) => void) => {
    const b = h("button", { "aria-pressed": String(pressed), onclick: () => {
      const on = b.getAttribute("aria-pressed") !== "true"
      b.setAttribute("aria-pressed", String(on))
      onclick(on)
    } }, text)
    return b
  }

  const controls = h("div", { class: "controls" },
    select(primaries, state.primary, (v) => ((state.primary = v as Primary), rebuild(`Load from ${label(state.primary)}`), schemaView.refresh()), "Where tiles come from"),
    select([["10000", "10,000 stops"], ["50000", "50,000 stops"]], String(state.dataset), (v) => ((state.dataset = Number(v)), rebuild(), void showSchema()), "Data size"),
    toggle("Cache", state.cache, (on) => ((state.cache = on), rebuild(on ? "Load, cache on" : "Load, cache off"))),
    toggle("Simulate failure of the first backend", state.outage, (on) => ((state.outage = on), rebuild(on ? "Load with the first backend down" : "Load"))),
    toggle("Dark theme", false, (on) => {
      state.theme = on ? "dark" : "light"
      timeAction(`Theme → ${state.theme}: the client style changes, the tiles don't`, () => m!.setTheme(state.theme))
    }),
    h("button", { onclick: () => void clearCache().then(() => rebuild("Load after clearing the cache")) }, "Clear cache"),
    h("span", { class: "hint" }, "Reload with the cache on to load from the Cache API."))

  // the generated Schema, fetched from the local XYZ server at run time
  let generated = "Fetching TileJSON…"
  const showSchema = async () => {
    if (!import.meta.env.DEV) {
      generated = "// The XYZ/TileJSON server runs only under the dev server (pnpm dev).\n// The codegen tab shows the same Schema, generated ahead of time."
      return schemaView.refresh()
    }
    const urls = ["stops", "routes"].map((source) => tilejsonUrl({ dataset: String(state.dataset), source }))
    generated = await Effect.runPromise(Effect.forEach(urls, (u) => Xyz.fetchTileJSON(u)).pipe(
      Effect.map((docs) => Xyz.codegen({ ...docs[0]!, vector_layers: docs.flatMap((d) => d.vector_layers ?? []), tilestats: { layers: docs.flatMap((d) => d.tilestats?.layers ?? []) } }, { from: urls.join(", ") })),
      Effect.catch((e) => Effect.succeed(`// ${e.reason} (${e.url}): the XYZ server needs the dev server`))
    ))
    schemaView.refresh()
  }
  const schemaView = files([
    { name: "Schema from TileJSON, at run time", src: () => generated },
    { name: "backends/generated/remote-sources.ts (codegen)", src: generatedSrc },
    { name: "backends/remote-style.ts", src: remoteStyleSrc }
  ])

  const filesTable = h("div", { class: "muted" }, "Reading public/backends/manifest.json…")
  void fetch(manifestUrl).then((r) => r.json() as Promise<Manifest>).then((mf) => {
    filesTable.replaceChildren(
      h("p", { class: "muted" }, `Baked by scripts/gen-backends.ts in ${mf.ms} ms for style version ${mf.version}${mf.version === version ? " (this page's)" : `, but this page has ${version}: PMTiles will be refused and fall back`}.`),
      h("table", { class: "num" },
        h("thead", {}, h("tr", {}, h("th", {}, "file"), h("th", {}, "size"), h("th", {}, "contents"))),
        h("tbody", {}, ...mf.files.map((f) => h("tr", {}, h("td", {}, f.file), h("td", {}, kb(f.bytes)), h("td", {}, f.tiles ? `${f.tiles} tiles, z0–14` : `${f.features?.toLocaleString()} features`))))))
  }, () => filesTable.replaceChildren("No manifest: run pnpm --filter demo gen:backends."))

  const results = h("div")
  const status = h("span", { class: "muted" })
  const stage = h("div", { class: "stage" })
  const go = async (auto: boolean) => {
    btn.disabled = true
    m?.dispose()
    m = undefined
    const rows = await run({
      cases: auto
        ? [{ stops: 10_000, zoom: 12 }, { stops: 10_000, zoom: 14 }, { stops: 50_000, zoom: 12 }, { stops: 50_000, zoom: 14 }]
        : [{ stops: 10_000, zoom: 13 }],
      primaries: ["pmtiles", "flatgeobuf", "cogp", "xyz", "live"],
      stage,
      onProgress: (msg) => {
        status.textContent = `Running: ${msg}…`
        console.log(`[backends-bench] ${msg}`) // scripts/browser-bench-backends.ts prints these
      }
    }).catch((e: unknown) => {
      ;(window as any).__backendsBench = { error: String(e) }
      status.textContent = `Failed: ${String(e)}`
      btn.disabled = false
      throw e
    })
    status.textContent = "Done."
    results.replaceChildren(h("p", { class: "muted" }, `This browser, ${new Date().toLocaleTimeString()}.`), benchTable(rows))
    ;(window as any).__backendsBench = { generatedAt: new Date().toISOString(), userAgent: navigator.userAgent, rows }
    btn.disabled = false
    rebuild()
  }
  const btn = h("button", { onclick: () => go(false) }, "Run in this browser")

  const root = h("div", { class: "page" },
    h("div", { class: "intro" },
      h("h2", {}, "Backends: any tiling system behind one TileService"),
      h("p", {}, "The Split page's style, with tiles from a pre-styled PMTiles archive (a static file baked at build time), a FlatGeobuf file tiled in the page, a third-party XYZ server described by TileJSON, or the live tile server. Each is a backend that states its storage, its encoding and the tiers it can make, in its type. The same combinators add retry, fallback to the live server (to the FlatGeobuf file on this static build, which has no server), request sharing and a Cache API cache to any of them.")),
    controls,
    h("div", { class: "split-layout" },
      h("div", {}, mapEl, log),
      h("dl", { class: "readouts" },
        h("dt", {}, "Tier asked for"), out.tier,
        h("dt", {}, "Tiles since the last action"), out.tiles,
        h("dt", {}, "Made by"), out.servedBy,
        h("dt", {}, "Cache"), out.cache,
        h("dt", {}, "Fallback and retries"), out.fallback,
        h("dt", {}, "Network (Resource Timing)"), out.net,
        h("dt", {}, "Tile latency (request → MapLibre)"), out.latency,
        h("dt", {}, "COGP: what the style read"), out.cogp)),
    h("h3", {}, "The code"),
    files([
      { name: "backends/pipeline.ts", src: pipelineSrc, note: `${sloc(pipelineSrc)} loc` },
      { name: "backends/controller.ts", src: controllerSrc, note: `${sloc(controllerSrc)} loc` },
      { name: "backends/assets.ts", src: assetsSrc, note: `${sloc(assetsSrc)} loc` },
      { name: "backends/bench.ts", src: benchSrc, note: `${sloc(benchSrc)} loc` }
    ]),
    h("h3", {}, "A remote source, typed from its TileJSON"),
    h("p", {}, "TileJSON's ", h("code", {}, "vector_layers"), " lists each layer's fields with a type. ", h("code", {}, "Xyz.sources"), " turns them into an Effect Schema and a ", h("code", {}, "Source"), " at run time; ", h("code", {}, "Xyz.codegen"), " writes the same thing as TypeScript, so ", h("code", {}, "tsc"), " checks a style written against someone else's tiles."),
    schemaView,
    h("h3", {}, "What the build step baked"),
    filesTable,
    h("h3", {}, "How it fits together"),
    h("ul", { class: "notes" },
      h("li", {}, h("strong", {}, "Capabilities in the type. "), "A tiler (live server, FlatGeobuf) makes every tier; a PMTiles archive the tier it was baked with; an XYZ server ", h("code", {}, "raw"), " only. ", h("code", {}, "Backend.getTile(xyz, { tier: \"prestyled\" })"), " does not compile; through the untyped TileService it fails with ", h("code", {}, "TierUnsupported"), ". Falling back to a tiler widens the chain to every tier, and a PNG archive can't fall back to vector tiles."),
      h("li", {}, h("strong", {}, "Pre-styled with no tile server. "), "The archive holds tiles with the style's feature-only parts baked in, stamped with the Split plan's hash. The theme is not in the plan (colours are baked as theme names), so the dark theme switch refetches nothing. Change the style's feature-only parts and the archive is refused: the live server answers until the build step bakes again."),
      h("li", {}, h("strong", {}, "Cache keys hold no user state. "), "A key is the backend's content version plus dataset, tileset, tier and z/x/y. Theme, the selected route and hover live in the client style and feature-state, so they never reach a key."),
      h("li", {}, h("strong", {}, "One pipeline for all: "), h("code", {}, "primary.pipe(withOutage, withRetry, withFallback(live), withDedup, withCache, observe)"), ". Retry backs off exponentially on retryable failures only; fallback reports why each backend was skipped; dedup shares in-flight tiles and only cancels the shared fetch when every waiter has gone.")),
    h("h3", {}, "Measured: cold and warm cache (headless Chromium)"),
    saved
      ? h("div", {}, h("p", { class: "muted" }, `Recorded ${new Date(saved.generatedAt).toLocaleString()} with pnpm bench:backends (software WebGL; times are quantised to ~16.7 ms frames; loopback network, so bytes matter more than milliseconds here). Benchmarks set fadeDuration: 0 so MapLibre reaches idle without its 300 ms label fade; that also makes it re-place every label on every frame, so rows at z14 and above include label work a production map (default fade) doesn't repeat per frame.`), benchTable(saved.rows))
      : h("p", { class: "muted" }, "No recording yet: run pnpm bench:backends."),
    h("div", { class: "reading" }, ...reading()),
    h("h3", {}, "Run it here"),
    h("p", {}, btn, " ", status, h("br"), h("small", { class: "muted" }, "10,000 stops at z13, every backend, cold then warm. The XYZ and live servers need the dev server.")),
    results,
    stage)

  return {
    root,
    mount: () => {
      void showSchema()
      const bench = new URLSearchParams(location.search).get("bench")
      // scripts/browser-bench-cogp.ts drives single loads, reading main-thread time over CDP between them
      if (bench === "rows") (window as any).__benchRows = { warmUp: () => warmUp(stage), prepare, load: (p: Primary, s: number, z: number, ph: "cold" | "warm") => load(stage, p, s, z, ph) }
      if (bench === "backends") void go(true)
      else rebuild()
    }
  }
}

/** The reading of bench-backends.json; kept next to the table, and updated when the numbers are re-recorded. */
const reading = () => [
  h("h3", {}, "Reading the numbers"),
  h("ul", {},
    h("li", {}, h("strong", {}, "Pre-styled PMTiles need no tile server and lose nothing to one. "), "Cold loads take 117–148 ms against 98–184 ms from the live server, within a frame or two at every size and zoom. At 50k stops and z14 the archive sends 201 KB against the live server's 485 KB, but only because the archive's tiles are gzipped and the live server sends them uncompressed: that is a deployment choice, not a property of the format. The fixed cost is four extra requests per load (each archive's first 16 KB with the root directory, and its metadata): 33 of the 40 KB at z12."),
    h("li", {}, h("strong", {}, "A warm cache removes the network, not the drawing. "), "Every warm load came entirely from the Cache API (0 bytes, 0 requests) and reached idle in 102–163 ms whatever the backend, because MapLibre's parsing and drawing dominate. On loopback that is at most two frames faster than cold for the prebuilt and live backends; on a real network the saving would be the round trips."),
    h("li", {}, h("strong", {}, "FlatGeobuf works for every tier, and is the expensive one. "), "Cold: 0.9 MB and 175 ms at 10k z14, 2.8 MB and 320 ms at 50k z14, and 11 MB and about 1 s at 50k z12. A FlatGeobuf point is about 200 bytes against a few in a quantised tile, each tile reads its own features (neighbours don't share reads), and clustered tiles read a 25% margin so clusters near the edge see their points. The index itself is cheap: reads are within 15% of the bytes of the features the bbox names. With the cache warm it is as fast as the others."),
    h("li", {}, h("strong", {}, "Raw tiles from a remote server are big, and the cache doesn't make them fast. "), "With no clusters, the XYZ tiles at 50k z12 are 2.6 MB against 12 KB pre-styled and clustered. Warm loads still take 328 ms there, because a raw tile's derivations run on the main thread after the cache (163 ms median per tile). Caching raw tiles saves bandwidth only; a cache after the bridge's derivation would save the time."),
    h("li", {}, h("strong", {}, "Not measured here: "), "retry and fallback timing. The smoke test checks the behaviour (three attempts with 40 and 80 ms backoff, then the live server for every tile); each failed tile costs that backoff before falling back."),
    h("li", {}, h("strong", {}, "Caveats: "), "one run per row, software WebGL with times quantised to ~16.7 ms frames, a loopback dev server with no latency, one machine. Treat differences under two frames as noise; the bytes are exact."))
]
