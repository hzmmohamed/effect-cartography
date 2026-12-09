import { diff } from "@maplibre/maplibre-gl-style-spec"
import { Compile, Runtime } from "@stagemap/style"
import * as maplibregl from "maplibre-gl"
import variantsSrc from "../compose/variants.ts?raw"
import { variants } from "../compose/variants.ts"
import { center, generate } from "../data.ts"
import kitSrc from "../examples/staged/kit.ts?raw"
import { routes, stops } from "../examples/staged/model.ts"
import { code, files, h } from "../ui/dom.ts"

const tiers = [
  ["static", "never", "theme tokens, colour maths, constants", "folded into literals", "recompile + setStyle(diff)"],
  ["zoom", `"zoom"`, "camera zoom", "top-level interpolate / step (hoisted for you)", "free, every frame"],
  ["feature", `"feature:stops"`, "a field of this layer's source", `["get", …]`, "tiles rebuilt when data changes"],
  ["host", `"feature:stops"`, "Source.derive(fn): any TypeScript", "hidden field written by setData", "runs once per feature on setData"],
  ["status", `"status:stops"`, "per-feature UI status (hover, selected)", `["feature-state", …]`, "repaint"],
  ["state", `"state"`, "app state (State.key)", `["global-state", …]`, "repaint in paint; banned in layout & filters"]
]

export const composePage = () => {
  const mapEl = h("div", { class: "map map-tall" })
  const diffEl = h("div", { class: "diff" })
  const buttons = h("div", { class: "variants", role: "tablist" })
  const compiled = variants.map((v) => Compile.compileSync(v.style, v.palette, { transition: { duration: 0, delay: 0 } }))
  let live: Runtime.Live | undefined

  const show = (i: number) => {
    buttons.querySelectorAll("button").forEach((b, j) => b.setAttribute("aria-selected", String(i === j)))
    const v = variants[i]!
    const cmds = diff(compiled[0]!.spec, compiled[i]!.spec)
    const counts: Record<string, number> = {}
    for (const c of cmds) counts[c.command] = (counts[c.command] ?? 0) + 1
    const notes = compiled[i]!.report.layers.flatMap((l) => l.notes.map((n) => `${l.id}: ${n}`))
    diffEl.replaceChildren(
      h("p", {}, h("code", {}, v.what)),
      h("p", { class: "muted" }, i === 0
        ? "The base style."
        : `vs base: ${cmds.length} MapLibre style-diff commands (${Object.entries(counts).map(([k, n]) => `${n} × ${k}`).join(", ")}).`),
      h("details", {}, h("summary", {}, "Compiler notes"), h("ul", {}, ...notes.map((n) => h("li", {}, n)))))
    live?.restyle(compiled[i]!)
  }
  variants.forEach((v, i) => buttons.append(h("button", { role: "tab", onclick: () => show(i) }, v.label)))

  const root = h("div", { class: "page" },
    h("div", { class: "intro" },
      h("h2", {}, "Styles as values: compose, share, evolve"),
      h("p", {}, "A style is an immutable value with an algebra: concat (with empty as identity), insertBefore with checked anchors, group, remove, and traversals like mapProperty. Expressions are values too, so a zoom curve or a colour rule is a named, reusable piece instead of a JSON fragment pasted into every layer.")),
    h("div", { class: "two" },
      h("div", {}, h("h3", {}, "One base, many variants"), buttons, mapEl, diffEl),
      h("div", {}, h("h3", {}, "The code"), files([{ name: "variants.ts", src: variantsSrc }, { name: "kit.ts (shared)", src: kitSrc }]))),
    h("h3", {}, "Where each expression runs"),
    h("p", { class: "muted" }, "Every Expr carries a phantom dependency type D. Properties accept only the tiers that are cheap there, and the compiler picks the MapLibre form."),
    h("table", { class: "tiers" },
      h("thead", {}, h("tr", {}, ...["tier", "D", "reads", "compiles to", "cost of a change"].map((t) => h("th", {}, t)))),
      h("tbody", {}, ...tiers.map((r) => h("tr", {}, ...r.map((c, i) => h("td", {}, i === 1 ? h("code", {}, c) : c)))))),
    h("h3", {}, "The rewrites the compiler does for you"),
    h("div", { class: "cards" },
      card("Zoom curves compose", "MapLibre only accepts [\"zoom\"] as the input of a top-level curve. stagemap lets you multiply, add or match on a curve anywhere, and pushes the operation into each stop.",
        `radius: Expr.mul(byZoom(1.5, 6), Expr.add(0.5, Expr.clamp(load, 0, 1.5)))\n// → ["interpolate", ["linear"], ["zoom"],\n//      10, ["*", 1.5, ["+", 0.5, …]],\n//      16, ["*", 6,   ["+", 0.5, …]]]`),
      card("visibleWhen picks its cost", "A condition on feature data becomes a filter (less in the tiles). A condition on app state becomes an opacity switch, so changing it never re-tiles.",
        `visibleWhen: Expr.gt(load, 0.8)          // → filter\nvisibleWhen: onSelectedRoute(stop.route)  // → circle-opacity: ["case", …, 1, 0]`),
      card("Statics fold away", "Theme tokens come from an Effect service; colour maths and constant arithmetic run in the compiler, so the JSON MapLibre sees is plain literals.",
        `Expr.darken(Expr.theme("accent"), 0.35)\n// light → "#8d2f0a"   dark → "#a65f1c"`)))

  const mount = () => {
    const map = new maplibregl.Map({ container: mapEl, style: compiled[0]!.spec, center: [center[0], center[1]], zoom: 11.5 })
    live = Runtime.attach(map, compiled[0]!)
    new ResizeObserver(() => map.resize()).observe(mapEl)
    map.once("load", () => {
      map.resize()
      const net = generate(6_000)
      live!.setData(routes, net.routes)
      live!.setData(stops, net.stops)
    })
    show(0)
  }
  return { root, mount }
}

const card = (title: string, body: string, src: string) =>
  h("div", { class: "card" }, h("h4", {}, title), h("p", {}, body), code(src, "small"))
