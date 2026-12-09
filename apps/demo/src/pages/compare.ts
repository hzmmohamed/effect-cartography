import type { Map } from "maplibre-gl"
import { center, generate, routeIds } from "../data.ts"
import type { Controller, Picked } from "../examples/controller.ts"
import rawCtrlSrc from "../examples/raw/controller.ts?raw"
import { createRaw } from "../examples/raw/controller.ts"
import rawStyleSrc from "../examples/raw/style.ts?raw"
import { compileStaged, createStaged, type Visibility } from "../examples/staged/controller.ts"
import stagedCtrlSrc from "../examples/staged/controller.ts?raw"
import kitSrc from "../examples/staged/kit.ts?raw"
import modelSrc from "../examples/staged/model.ts?raw"
import stagedStyleSrc from "../examples/staged/style.ts?raw"
import type { ThemeName } from "../examples/palettes.ts"
import { files, h, ms } from "../ui/dom.ts"
import { sloc } from "../ui/highlight.ts"

/** What each version asks MapLibre to do, per action (see bench-node for the derivation). */
const calls: Record<string, { raw: string; staged: string }> = {
  route: { raw: "4 × setFilter → stops + routes re-tiled", staged: "setGlobalStateProperty → per-feature repaint (paint) or re-tile (filter)" },
  strategy: { raw: "(unchanged)", staged: "recompile with another visibleWhen strategy → setStyle(diff)" },
  select: { raw: "setFilter(stop-selected) → stops re-tiled", staged: "setFeatureState × 2 → repaint" },
  theme: { raw: "setStyle(diff) → setPaintProperty × n", staged: "recompile with Theme → setStyle(diff)" },
  wide: { raw: "setStyle(diff) → setPaintProperty × n", staged: "recompile with accessible → setStyle(diff)" },
  data: { raw: "setData × 2 (load computed in a layer expression)", staged: "setData × 2 (derived load computed once)" }
}

export const comparePage = () => {
  const state = { theme: "light" as ThemeName, wide: false, route: null as string | null, n: 10_000, visibility: "paint" as Visibility }
  const panes = (["raw", "staged"] as const).map((kind) => {
    const mapEl = h("div", { class: "map" })
    const log = h("div", { class: "log" }, "—")
    const pick = h("div", { class: "pick" }, "Click a stop")
    return { kind, mapEl, log, pick, ctl: undefined as Controller | undefined }
  })

  const timeAction = async (key: string, act: (c: Controller) => void) => {
    await Promise.all(panes.map(async (p) => {
      const map = p.ctl!.map
      const done = new Promise<void>((r) => map.once("idle", () => r()))
      const t0 = performance.now()
      act(p.ctl!)
      map.triggerRepaint()
      await done
      const t = performance.now() - t0
      p.log.replaceChildren(h("strong", {}, `${ms(t)} ms`), " to idle · ", calls[key]![p.kind])
    }))
  }

  const routeSel = h("select", {
    onchange: (e) => {
      state.route = (e.target as HTMLSelectElement).value || null
      timeAction("route", (c) => c.selectRoute(state.route))
    }
  }, h("option", { value: "" }, "All routes"), ...routeIds.map((r) => h("option", { value: r }, r)))
  const nSel = h("select", {
    onchange: (e) => {
      state.n = Number((e.target as HTMLSelectElement).value)
      const net = generate(state.n)
      timeAction("data", (c) => c.setData(net))
    }
  }, ...[2_000, 10_000, 50_000].map((n) => h("option", { value: String(n), selected: n === state.n }, `${n.toLocaleString()} stops`)))
  const themeBtn = h("button", {
    onclick: () => {
      state.theme = state.theme === "light" ? "dark" : "light"
      themeBtn.setAttribute("aria-pressed", String(state.theme === "dark"))
      timeAction("theme", (c) => c.setTheme(state.theme))
      compiledView.refresh()
    }
  }, "Dark theme")
  const wideBtn = h("button", {
    onclick: () => {
      state.wide = !state.wide
      wideBtn.setAttribute("aria-pressed", String(state.wide))
      timeAction("wide", (c) => c.setWide(state.wide))
      compiledView.refresh()
    }
  }, "Wider lines")

  const stratSel = h("select", {
    title: "How stagemap compiles visibleWhen",
    onchange: (e) => {
      state.visibility = (e.target as HTMLSelectElement).value as Visibility
      timeAction("strategy", (c) => (c as ReturnType<typeof createStaged>).setVisibility?.(state.visibility))
      compiledView.refresh()
    }
  }, h("option", { value: "paint" }, "stagemap: visibleWhen → paint"), h("option", { value: "filter" }, "stagemap: visibleWhen → filter"))

  const compiled = () => compileStaged(state.theme, state.wide, state.visibility)
  const compiledView = files([
    { name: "compiled style JSON", src: () => JSON.stringify(compiled().spec, null, 2) },
    { name: "compiler report", src: () => JSON.stringify(compiled().report, null, 2) }
  ])

  const rawFiles = [
    { name: "style.ts", src: rawStyleSrc, note: `${sloc(rawStyleSrc)} loc` },
    { name: "controller.ts", src: rawCtrlSrc, note: `${sloc(rawCtrlSrc)} loc` }
  ]
  const stagedFiles = [
    { name: "model.ts", src: modelSrc, note: `${sloc(modelSrc)} loc` },
    { name: "kit.ts", src: kitSrc, note: `${sloc(kitSrc)} loc` },
    { name: "style.ts", src: stagedStyleSrc, note: `${sloc(stagedStyleSrc)} loc` },
    { name: "controller.ts", src: stagedCtrlSrc, note: `${sloc(stagedCtrlSrc)} loc` }
  ]

  const col = (p: (typeof panes)[number], title: string, sub: string, fs: Parameters<typeof files>[0]) =>
    h("section", { class: `pane pane-${p.kind}` },
      h("header", {}, h("h3", {}, title), h("p", {}, sub)),
      p.mapEl, p.log, p.pick,
      files(fs),
      p.kind === "staged" ? h("details", {}, h("summary", {}, "What the compiler produced"), compiledView) : null)

  const root = h("div", { class: "page" },
    h("div", { class: "intro" },
      h("h2", {}, "Same map, two ways of writing it"),
      h("p", {}, "Both maps run the same synthetic network of Cairo routes and stops, and react to the same controls. Left: hand-written MapLibre style JSON, the usual way. Right: the same style written with stagemap and compiled to MapLibre. Hover and click stops. Each control reports how long MapLibre took to settle and what it had to do.")),
    h("div", { class: "controls" }, routeSel, nSel, themeBtn, wideBtn, stratSel, h("span", { class: "hint" }, "Cameras are linked.")),
    h("div", { class: "split" },
      col(panes[0]!, "MapLibre style JSON", "Imperative wiring: setFilter, setStyle and casts", rawFiles),
      col(panes[1]!, "stagemap", "Typed expressions, compiled to the cheapest MapLibre form", stagedFiles)))

  const mount = () => {
    const init = { center: [center[0], center[1]] as [number, number], zoom: 11.5 }
    panes[0]!.ctl = createRaw(panes[0]!.mapEl, init)
    panes[1]!.ctl = createStaged(panes[1]!.mapEl, init)
    const net = generate(state.n)
    for (const p of panes) {
      const c = p.ctl!
      new ResizeObserver(() => c.map.resize()).observe(p.mapEl)
      c.map.once("load", () => {
        c.map.resize()
        c.setData(net)
      })
      c.onPick((x: Picked | null) =>
        p.pick.replaceChildren(x ? h("span", {}, h("strong", {}, x.name), ` · ${x.riders} riders / ${x.capacity} capacity`) : "Click a stop"))
    }
    ;(window as any).__maps = { raw: panes[0]!.ctl!.map, staged: panes[1]!.ctl!.map } // for scripts/smoke.ts
    // link cameras
    let syncing = false
    const link = (a: Map, b: Map) =>
      a.on("move", () => {
        if (syncing) return
        syncing = true
        b.jumpTo({ center: a.getCenter(), zoom: a.getZoom(), bearing: a.getBearing(), pitch: a.getPitch() })
        syncing = false
      })
    link(panes[0]!.ctl!.map, panes[1]!.ctl!.map)
    link(panes[1]!.ctl!.map, panes[0]!.ctl!.map)
  }
  return { root, mount }
}
