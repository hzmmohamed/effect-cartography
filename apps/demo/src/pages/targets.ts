// One stagemap style, compiled for three renderers. Each column records the
// map calls its runtime makes for the same setState / setStatus; the web
// column also drives a real MapLibre GL JS map.
import { commands } from "@stagemap/maplibre-native"
import nativeMapSrc from "../../../../packages/maplibre-native/src/NativeMap.ts?raw"
import { Compile, Recorder, Runtime, Target } from "@stagemap/style"
import recorderSrc from "../../../../packages/style/src/Recorder.ts?raw"
import targetSrc from "../../../../packages/style/src/Target.ts?raw"
import * as maplibregl from "maplibre-gl"
import { center, generate, routeIds } from "../data.ts"
import { palettes } from "../examples/palettes.ts"
import { routes, selectedRoute, StopStatus, stops } from "../examples/staged/model.ts"
import { transit } from "../examples/staged/style.ts"
import pageSrc from "./targets.ts?raw"
import { files, h } from "../ui/dom.ts"

type Visibility = "paint" | "filter"

const columns = [
  { key: "web", target: Target.maplibreGL(6), blurb: "global-state and feature-state: nothing is lowered" },
  { key: "native", target: Target.maplibreReactNative11, blurb: "what maplibre-react-native 11.5 bundles: feature-state yes, global-state no" },
  { key: "legacy", target: Target.maplibreNativeLegacy, blurb: "an older SDK: no global-state, no feature-state" }
] as const

const compile = (target: Target.Target, visibleWhen: Visibility) =>
  Compile.compileSync(transit, palettes.light, { target, visibleWhen, transition: { duration: 0, delay: 0 } })

const clip = (s: string, n = 180) => (s.length > n ? `${s.slice(0, n)}…` : s)

export const targetsPage = () => {
  const net = generate(2_000)
  const stopIds = net.stops.slice(0, 6).map((s) => s.properties.id)
  const state = { visibleWhen: "paint" as Visibility, stop: stopIds[0]! }

  const cols = columns.map((c) => {
    const log = h("ol", { class: "ops", "data-target": c.key })
    const summary = h("div", { class: "log" }, "—")
    return {
      ...c,
      log,
      summary,
      view: undefined as unknown as ReturnType<typeof files>,
      mapEl: c.key === "web" ? h("div", { class: "map" }) : null,
      compiled: compile(c.target, state.visibleWhen),
      rec: undefined as Recorder.Recorder | undefined,
      live: undefined as Runtime.Live | undefined,
      map: undefined as maplibregl.Map | undefined,
      mapLive: undefined as Runtime.Live | undefined
    }
  })

  for (const col of cols) {
    col.view = files([
      { name: "compiled style JSON", src: () => JSON.stringify(col.compiled.spec, null, 2) },
      { name: "target report", src: () => JSON.stringify(col.compiled.report.target, null, 2) }
    ])
  }
  const web = () => cols[0]!

  /** Compile, attach a Recorder (and, for the web column, the real map), load data. */
  const boot = (col: (typeof cols)[number]) => {
    col.compiled = compile(col.target, state.visibleWhen)
    col.rec = Recorder.make(col.compiled.spec)
    col.live = Runtime.attach(col.rec, col.compiled)
    col.live.setData(routes, net.routes)
    col.live.setData(stops, net.stops)
    col.rec.take()
    if (col.mapLive) col.mapLive.restyle(col.compiled)
    col.view.refresh()
  }

  /** Run one action on every column and show what each runtime asked its map to do. */
  const act = (label: string, f: (live: Runtime.Live) => void) => {
    for (const col of cols) {
      f(col.live!)
      if (col.mapLive) f(col.mapLive)
      const ops = col.rec!.take()
      const kinds = new Map<string, number>()
      for (const o of ops) kinds.set(o.op, (kinds.get(o.op) ?? 0) + 1)
      col.summary.replaceChildren(
        h("strong", {}, label),
        " → ",
        ops.length ? [...kinds].map(([k, n]) => `${n} × ${k}`).join(", ") : "no map calls"
      )
      col.log.replaceChildren(...ops.map((o) => h("li", {}, h("code", {}, clip(Recorder.format(o))))))
    }
  }

  const routeSel = h("select", {
    "aria-label": "selected route",
    onchange: (e) => {
      const v = (e.target as HTMLSelectElement).value || null
      act(`setState(selectedRoute, ${JSON.stringify(v)})`, (live) => live.setState(selectedRoute, v))
    }
  }, h("option", { value: "" }, "All routes"), ...routeIds.slice(0, 6).map((r) => h("option", { value: r }, r)))

  const stopSel = h("select", {
    "aria-label": "stop",
    onchange: (e) => (state.stop = (e.target as HTMLSelectElement).value)
  }, ...stopIds.map((id) => h("option", { value: id }, `stop ${id}`)))

  const statusBtn = (tag: "Idle" | "Hovered" | "Selected") =>
    h("button", {
      onclick: () => act(`setStatus(stops, ${state.stop}, ${tag})`, (live) => live.setStatus(stops, state.stop, StopStatus[tag]))
    }, tag)

  const visSel = h("select", {
    "aria-label": "visibleWhen",
    onchange: (e) => {
      state.visibleWhen = (e.target as HTMLSelectElement).value as Visibility
      // a recompile starts from initial state; bring the real map back there too
      routeSel.value = ""
      web().mapLive?.setState(selectedRoute, null)
      for (const id of stopIds) web().mapLive?.setStatus(stops, id, StopStatus.Idle)
      for (const col of cols) boot(col)
      for (const col of cols) col.summary.replaceChildren(`recompiled with visibleWhen: ${state.visibleWhen}`)
      for (const col of cols) col.log.replaceChildren()
      report.replaceChildren(...reportRows())
    }
  }, h("option", { value: "paint" }, "visibleWhen → paint"), h("option", { value: "filter" }, "visibleWhen → filter"))

  const reportRows = () =>
    cols.flatMap((col) => {
      const t = col.compiled.report.target
      const rows = t.lowerings.length
        ? t.lowerings.map((l) => h("tr", {}, h("td", {}, col.target.name), h("td", {}, h("code", {}, l.capability)), h("td", {}, l.what), h("td", {}, l.cost)))
        : [h("tr", {}, h("td", {}, col.target.name), h("td", {}, "—"), h("td", {}, "nothing lowered"), h("td", {}, "—"))]
      const calls = t.state.map((s) => `${s.key}: ${s.calls.length} call(s)`).join("; ")
      return [...rows, h("tr", {}, h("td", {}, ""), h("td", {}, h("small", {}, "setState")), h("td", { colspan: "2" }, h("small", {}, calls || "—")))]
    })
  const report = h("tbody", {}, ...reportRows())

  const root = h("div", { class: "page" },
    h("div", { class: "intro" },
      h("h2", {}, "One style, several renderers"),
      h("p", {}, "MapLibre Native (Android and iOS, through maplibre-react-native) supports less of the style spec than MapLibre GL JS: no global-state, feature-state only on recent SDKs, no promoteId. ",
        h("code", {}, "Compile.compile(style, { target })"),
        " lowers what a target lacks, and the runtime turns the same ",
        h("code", {}, "setState"), " / ", h("code", {}, "setStatus"),
        " calls into the map calls that target understands. Each column below records those calls. The web column also drives a real map; the native columns only log, since this page can't run a phone.")),
    h("div", { class: "controls" }, routeSel, stopSel, statusBtn("Idle"), statusBtn("Hovered"), statusBtn("Selected"), visSel,
      h("span", { class: "hint" }, "Every action runs on all three columns.")),
    h("div", { class: "targets" },
      ...cols.map((col) =>
        h("section", { class: "pane" },
          h("header", {}, h("h3", {}, col.target.name), h("p", {}, col.blurb)),
          col.mapEl,
          col.summary,
          col.log,
          h("details", { open: col.key !== "web" }, h("summary", {}, "Compiled for this target"), col.view)))),
    h("h3", {}, "What the compiler lowered, and what it costs"),
    h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "target"), h("th", {}, "capability"), h("th", {}, "lowering"), h("th", {}, "runtime cost"))), report),
    h("h3", {}, "MapLike calls → maplibre-react-native 11"),
    h("p", { class: "muted" }, "From ", h("code", {}, "@stagemap/maplibre-native"), ", typed against maplibre-react-native 11.5.1. Not run on a device."),
    h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "runtime call"), h("th", {}, "native"), h("th", {}, "kind"), h("th", {}, "note"))),
      h("tbody", {}, ...commands.map((c) => h("tr", {}, h("td", {}, h("code", {}, c.call)), h("td", {}, h("code", {}, c.native)), h("td", {}, c.kind), h("td", {}, c.note))))),
    h("h3", {}, "The code"),
    files([
      { name: "Target.ts", src: targetSrc },
      { name: "Recorder.ts", src: recorderSrc },
      { name: "NativeMap.ts", src: nativeMapSrc, note: "maplibre-native" },
      { name: "targets.ts", src: pageSrc, note: "this page" }
    ]))

  const mount = () => {
    for (const col of cols) boot(col)
    const col = web()
    const map = new maplibregl.Map({ container: col.mapEl!, style: col.compiled.spec, center: [center[0], center[1]], zoom: 11.5 })
    col.map = map
    new ResizeObserver(() => map.resize()).observe(col.mapEl!)
    map.once("load", () => {
      col.mapLive = Runtime.attach(map, col.compiled)
      col.mapLive.setData(routes, net.routes)
      col.mapLive.setData(stops, net.stops)
    })
    ;(window as unknown as { __targets: unknown }).__targets = { map } // for scripts/smoke.ts
  }
  return { root, mount }
}
