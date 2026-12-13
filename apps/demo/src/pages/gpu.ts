// The transit style with its data layers compiled to shaders (the gpu target),
// drawn inside MapLibre as custom layers; or the same style through MapLibre,
// for comparison. Every action is timed to the map's next `idle`.
import pickGpuSrc from "../../../../packages/pick/src/Gpu.ts?raw"
import gpuSrc from "../../../../packages/style/src/Gpu.ts?raw"
import glslSrc from "../../../../packages/style/src/gpu/Glsl.ts?raw"
import hostSrc from "../../../../packages/style/src/gpu/Host.ts?raw"
import lowerSrc from "../../../../packages/style/src/gpu/Lower.ts?raw"
import * as Option from "effect/Option"
import { routeIds } from "../data.ts"
import type { ThemeName } from "../examples/palettes.ts"
import driverSrc from "../gpu/driver.ts?raw"
import { type Config, create, type Driver, type Instancing, type LoadBreakdown, type Renderer, type Timing } from "../gpu/driver.ts"
import { runProbe } from "../gpu/probe.ts"
import { files, h, ms } from "../ui/dom.ts"
import pageSrc from "./gpu.ts?raw"

const q = new URLSearchParams(location.search)
const initial: Config = {
  target: q.get("target") === "maplibre" ? "maplibre" : "gpu",
  instanced: (["auto", "on", "off"] as const).find((x) => x === q.get("instanced")) ?? "auto",
  n: Number(q.get("n") ?? 50_000),
  worker: q.get("worker") !== "off",
  defer: q.get("defer") !== "off",
  // the remote runner's benchmarks only (`?fade=0`); interactive use keeps MapLibre's label fade
  ...(q.has("fade") ? { fadeDuration: Number(q.get("fade")) } : {})
}

declare global {
  interface Window {
    /** For scripts (smoke, benchmark, remote runner): the current driver, once its data is loaded. */
    __gpu?: { readonly loaded: Promise<Timing>; readonly driver: Driver; readonly probe: typeof runProbe }
  }
}

export const gpuPage = () => {
  let config = initial
  let theme: ThemeName = "light"
  let driver: Driver | undefined
  const mapEl = h("div", { class: "map map-tall" })
  const log = h("ol", { class: "ops gpu-log" })
  const hover = h("span", { class: "hint" }, "Hover or click a stop.")
  const decisions = h("tbody")
  const bindings = h("div")
  const stats = h("p", { class: "muted" })
  const breakdown = h("tbody")
  let lastLoad: Timing | undefined
  /** The last load, split by where its main-thread time went. */
  const showBreakdown = () => {
    const b: LoadBreakdown | undefined = driver?.breakdown()
    if (!b || !lastLoad) {
      breakdown.replaceChildren(h("tr", {}, h("td", { colspan: "2" }, driver?.config.target === "maplibre" ? "MapLibre target: everything goes through MapLibre's setData." : "Loading…")))
      return
    }
    const row = (k: string, v: string | Node) => h("tr", {}, h("th", {}, k), h("td", {}, v))
    breakdown.replaceChildren(
      row("time to idle", `${ms(lastLoad.ms)} ms`),
      row("columns, main thread", `${ms(b.columnsMs)} ms`),
      row("columns, worker", b.workerMs ? `${ms(b.workerMs)} ms (off the main thread)` : "– (main thread)"),
      row("WebGL upload", `${ms(b.uploadMs)} ms`),
      row("MapLibre data hand-off", b.handoffMs !== undefined
        ? `${ms(b.handoffMs)} ms (stops, for the labels)`
        : b.waiting.length ? `none yet: ${b.waiting.join(", ")} wait for the labels' zoom range (z14+)` : "none"),
      row("longest main-thread task", lastLoad.longTasks ? `${ms(lastLoad.longestMs)} ms (${lastLoad.longTasks} over 50 ms)` : "none over 50 ms"),
      row("where columns were built", h("span", {}, b.where.join("; ")))
    )
  }
  const shaders = h("div")

  const note = (label: string, t: Timing) => {
    log.prepend(h("li", {},
      h("strong", {}, `${ms(t.ms)} ms`), ` to idle · ${label}`,
      t.longTasks ? h("span", { class: "err" }, ` · ${t.longTasks} long task(s), longest ${ms(t.longestMs)} ms`) : " · no long tasks"))
    while (log.children.length > 14) log.lastChild!.remove()
  }

  const report = () => {
    if (!driver) return
    const c = driver.compiled()
    const rows = c.report.gpu?.layers ?? c.spec.layers.map((l) => ({ id: l.id, type: l.type, renderer: "maplibre" as const, reason: "maplibre target" }))
    decisions.replaceChildren(...rows.map((d) =>
      h("tr", {}, h("td", {}, h("code", {}, d.id)), h("td", {}, d.type), h("td", {}, d.renderer === "gpu" ? h("strong", {}, "stagemap shader") : "MapLibre"), h("td", {}, d.reason ?? ""))))
    bindings.replaceChildren(...(c.gpu?.layers ?? []).map((l) =>
      h("details", { open: l.id === "stop-dots" },
        h("summary", {}, h("code", {}, l.id), ` · ${l.bindings.length} bindings, ${l.attributes.length} attributes, ${l.state.length} state and ${l.theme.length} theme uniforms, ${l.status.length} status channel(s)`),
        h("table", {},
          h("thead", {}, h("tr", {}, h("th", {}, "property"), h("th", {}, "subtree"), h("th", {}, "rate"), h("th", {}, "bound as"))),
          h("tbody", {}, ...l.bindings.map((b) =>
            h("tr", {}, h("td", {}, b.property), h("td", {}, h("code", {}, b.expression)), h("td", {}, h("span", { class: `rate rate-${b.rate.split(" ")[0]}` }, b.rate)), h("td", {}, h("code", {}, b.binding)))))))))
    const s = driver.live.gpu?.stats
    stats.replaceChildren(s
      ? `Uploads: ${s.uploads.map((u) => `${u.layer} ${u.features.toLocaleString()} features, columns ${ms(u.buildMs)} ms + WebGL ${ms(u.uploadMs)} ms`).join("; ")}. ` +
        `Program builds: ${Object.entries(s.programs).map(([k, v]) => `${k} ×${v}`).join(", ")}. Instanced: ${Object.entries(s.instanced).map(([k, v]) => `${k} ${v ? "yes" : "no"}`).join(", ") || "not yet drawn"}.`
      : "MapLibre target: no gpu layers.")
    const plans = c.gpu?.layers ?? []
    const inst = driver.live.gpu?.stats.instanced
    shaders.replaceChildren(plans.length
      ? files(plans.flatMap((l) => {
        const v = inst?.[l.id] ? l.shaders.instanced : l.shaders.plain
        return [{ name: `${l.id}.vert`, src: v.vertex }, { name: `${l.id}.frag`, src: v.fragment }]
      }))
      : h("p", { class: "muted" }, "Switch the target to gpu to see the generated shaders."))
  }

  const start = (next: Config) => {
    driver?.dispose()
    lastLoad = undefined
    config = next
    theme = "light"
    themeBtn.textContent = "Dark theme"
    routeSel.value = ""
    const el = h("div", { style: "height:100%" })
    mapEl.replaceChildren(el)
    const d = create(el, config)
    driver = d
    d.map.on("mousemove", (e) => {
      const hit = d.pick(e.point.x, e.point.y)
      const id = Option.match(hit, { onNone: () => null, onSome: (p) => String(p.id) })
      d.map.getCanvas().style.cursor = id ? "pointer" : ""
      hover.textContent = Option.match(hit, {
        onNone: () => "Nothing under the pointer.",
        onSome: (p) => `${String(p.properties.name)} · ${String(p.properties.riders)}/${String(p.properties.capacity)} riders · route ${String(p.properties.route)}`
      })
      void d.hover(id)
    })
    d.map.on("click", (e) => {
      const hit = d.pick(e.point.x, e.point.y)
      const id = Option.match(hit, { onNone: () => null, onSome: (p) => String(p.id) })
      void d.select(id).then((t) => note(`select ${id ?? "nothing"}`, t))
    })
    new ResizeObserver(() => d.map.resize()).observe(el)
    const loaded = d.ready.then(() => d.load())
    window.__gpu = { loaded, driver: d, probe: runProbe }
    void loaded.then((t) => {
      lastLoad = t
      note(`load ${config.n.toLocaleString()} stops (${config.target}${config.target === "gpu" ? `, instancing ${config.instanced}, columns ${config.worker ? "in a worker" : "on the main thread"}, MapLibre data ${config.defer ? "deferred" : "at once"}` : ""})`, t)
      report()
      showBreakdown()
    })
    // the labels' hand-off happens when the camera reaches z14: show it when it has
    d.map.on("zoomend", () => setTimeout(showBreakdown, 0))
    report()
    showBreakdown()
  }

  const targetSel = h("select", {
    "aria-label": "target",
    onchange: (e) => start({ ...config, target: (e.target as HTMLSelectElement).value as Renderer })
  }, h("option", { value: "gpu" }, "target: gpu (shaders)"), h("option", { value: "maplibre" }, "target: MapLibre"))
  const instSel = h("select", {
    "aria-label": "instancing",
    onchange: (e) => {
      const mode = (e.target as HTMLSelectElement).value as Instancing
      config = { ...config, instanced: mode }
      void driver?.instancing(mode).then((t) => {
        note(`instancing ${mode}`, t)
        report()
      })
    }
  }, h("option", { value: "auto" }, "instancing: auto"), h("option", { value: "on" }, "instancing: on"), h("option", { value: "off" }, "instancing: off"))
  const nSel = h("select", {
    "aria-label": "stops",
    onchange: (e) => start({ ...config, n: Number((e.target as HTMLSelectElement).value) })
  }, ...[5_000, 50_000, 200_000].map((n) => h("option", { value: String(n) }, `${n.toLocaleString()} stops`)))
  const routeSel = h("select", {
    "aria-label": "selected route",
    onchange: (e) => {
      const r = (e.target as HTMLSelectElement).value || null
      void driver?.filter(r).then((t) => note(`route filter → ${r ?? "all"}`, t))
    }
  }, h("option", { value: "" }, "All routes"), ...routeIds.map((r) => h("option", { value: r }, r)))
  const themeBtn = h("button", {
    onclick: () => {
      theme = theme === "light" ? "dark" : "light"
      themeBtn.textContent = theme === "light" ? "Dark theme" : "Light theme"
      void driver?.theme(theme).then((t) => {
        note(`theme → ${theme}`, t)
        report()
      })
    }
  }, "Dark theme")
  const randomBtn = h("button", {
    onclick: () => {
      const id = driver!.ids[Math.floor(Math.random() * driver!.ids.length)]!
      void driver?.select(id).then((t) => note(`select ${id}`, t))
    }
  }, "Select a random stop")
  const workerSel = h("select", {
    "aria-label": "columns",
    onchange: (e) => start({ ...config, worker: (e.target as HTMLSelectElement).value === "worker" })
  }, h("option", { value: "worker" }, "columns: worker"), h("option", { value: "main" }, "columns: main thread"))
  const deferSel = h("select", {
    "aria-label": "MapLibre data",
    onchange: (e) => start({ ...config, defer: (e.target as HTMLSelectElement).value === "defer" })
  }, h("option", { value: "defer" }, "MapLibre data: from z14"), h("option", { value: "eager" }, "MapLibre data: at once"))
  workerSel.value = initial.worker === false ? "main" : "worker"
  deferSel.value = initial.defer === false ? "eager" : "defer"
  targetSel.value = initial.target
  instSel.value = initial.instanced
  nSel.value = String(initial.n)

  const root = h("div", { class: "page" },
    h("div", { class: "intro" },
      h("h2", {}, "GPU: data layers as shaders, inside MapLibre"),
      h("p", {}, h("code", {}, "Compile.compile(style, { target: Target.gpu() })"),
        " compiles the circle and line layers to WebGL2 programs, each subtree bound at the rate its dependency tier changes: feature fields become vertex attributes (evaluated once per feature on the CPU, uploaded once), theme tokens and colour maths become uniforms, app state becomes uniforms, zoom is a uniform, hover and selection are one texel per stop. ",
        "MapLibre keeps the background, the labels, the camera and the gestures; the shaders are custom layers at their place in the layer order. ",
        "A route filter or a theme switch is then a uniform and the next frame, at any number of stops.")),
    h("div", { class: "controls" }, targetSel, instSel, nSel, workerSel, deferSel, routeSel, themeBtn, randomBtn, hover),
    mapEl,
    h("h3", {}, "Time to idle, per action"),
    h("p", { class: "muted" }, "Measured here, in this browser. The label fade is MapLibre's default (300 ms): the labels stay in MapLibre and read the route filter too, so a filter waits for their fade before the map is idle, even below z14 where they are hidden. The benchmarks run with the fade off and say so."),
    log,
    h("h3", {}, "The last load, part by part"),
    h("p", { class: "muted" },
      "On the gpu target the stops' columns are built in a Web Worker (packed to typed arrays here, built there, transferred back), and MapLibre gets the stops only when its one layer that reads them, the labels, can draw: from z14. ",
      "Below that a load never serialises 200k stops for MapLibre's worker. Zooming in past z14 hands them over once, only the fields the labels read; that hand-off is the one long task left, and it shows here when it happens. ",
      "The two selects above switch each part back to compare."),
    h("table", { class: "breakdown" }, breakdown),
    stats,
    h("h3", {}, "Where each layer is drawn"),
    h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "layer"), h("th", {}, "type"), h("th", {}, "drawn by"), h("th", {}, "why"))), decisions),
    h("h3", {}, "The binding plan: which subtree went to which rate"),
    bindings,
    h("h3", {}, "The generated shaders"),
    shaders,
    h("h3", {}, "The code"),
    files([
      { name: "Gpu.ts", src: gpuSrc, note: "the target" },
      { name: "Lower.ts", src: lowerSrc, note: "tiers → rates" },
      { name: "Glsl.ts", src: glslSrc },
      { name: "Host.ts", src: hostSrc, note: "custom layers" },
      { name: "pick Gpu.ts", src: pickGpuSrc, note: "picking" },
      { name: "driver.ts", src: driverSrc },
      { name: "gpu.ts", src: pageSrc, note: "this page" }
    ]))

  return { root, mount: () => start(initial) }
}
