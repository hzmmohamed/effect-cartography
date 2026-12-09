import "maplibre-gl/dist/maplibre-gl.css"
import { setWorkerUrl } from "maplibre-gl"
// MapLibre finds its worker next to its own module; once bundled it isn't there, so emit it and say where
import maplibreWorker from "maplibre-gl/dist/maplibre-gl-worker.mjs?url"
import "./styles.css"
import { backendsPage } from "./pages/backends.ts"
import { benchPage } from "./pages/bench.ts"
import { comparePage } from "./pages/compare.ts"
import { composePage } from "./pages/compose.ts"
import { gpuPage } from "./pages/gpu.ts"
import { pickPage } from "./pages/pick.ts"
import { splitPage } from "./pages/split.ts"
import { tapesPage } from "./pages/tapes.ts"
import { targetsPage } from "./pages/targets.ts"
import { typesPage } from "./pages/types.ts"
import { validationPage } from "./pages/validation.ts"
import { h } from "./ui/dom.ts"

const pages = {
  compare: { label: "Compare", make: comparePage },
  compose: { label: "Compose & evolve", make: composePage },
  types: { label: "Type safety", make: typesPage },
  split: { label: "Split", make: splitPage },
  backends: { label: "Backends", make: backendsPage },
  pick: { label: "Pick", make: pickPage },
  validation: { label: "Validation", make: validationPage },
  tapes: { label: "Tapes", make: tapesPage },
  targets: { label: "Targets", make: targetsPage },
  gpu: { label: "GPU", make: gpuPage },
  bench: { label: "Benchmarks", make: benchPage }
} as const
type Key = keyof typeof pages

setWorkerUrl(maplibreWorker)

const main = h("main")
const nav = h("nav", {}, ...Object.entries(pages).map(([k, p]) => h("a", { href: `#${k}`, "data-k": k }, p.label)))
const built: Partial<Record<Key, HTMLElement>> = {}

const route = () => {
  const k = (location.hash.slice(1) || "compare") as Key
  const key: Key = k in pages ? k : "compare"
  nav.querySelectorAll("a").forEach((a) => a.setAttribute("aria-current", String(a.dataset.k === key)))
  for (const el of Object.values(built)) el!.hidden = true
  if (!built[key]) {
    const { root, mount } = pages[key].make()
    built[key] = root
    main.append(root)
    mount()
  }
  built[key]!.hidden = false
}

// GitHub Pages serves the built site: say what needs the dev server instead of failing silently
const staticNote = import.meta.env.DEV
  ? null
  : h("p", { class: "static-note" },
    "Static build: options that need the dev server (the HTTP tile server, server picking, the XYZ endpoint, the fallback to a live server) are hidden. Clone the repo and run ",
    h("code", {}, "pnpm dev"),
    " for everything.")

// `?embed`: the page alone, for the GPU remote runner's iframe
const embed = new URLSearchParams(location.search).has("embed")
if (embed) document.body.classList.add("embed")
document.body.append(
  embed ? "" : h("header", { class: "top" },
    h("div", {},
      h("h1", {}, "effect-cartography"),
      h("p", {}, "Typed, staged map styles on Effect, compiled to MapLibre. A proof of concept (packages: ",
        h("code", {}, "@stagemap/*"), ") · ",
        h("a", { href: "https://github.com/hzmmohamed/effect-cartography" }, "source"))),
    nav),
  ...(staticNote && !embed ? [staticNote] : []),
  main)
addEventListener("hashchange", route)
route()
