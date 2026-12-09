import "maplibre-gl/dist/maplibre-gl.css"
import "./styles.css"
import { backendsPage } from "./pages/backends.ts"
import { benchPage } from "./pages/bench.ts"
import { comparePage } from "./pages/compare.ts"
import { composePage } from "./pages/compose.ts"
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
  targets: { label: "Targets", make: targetsPage },
  tapes: { label: "Tapes", make: tapesPage },
  bench: { label: "Benchmarks", make: benchPage }
} as const
type Key = keyof typeof pages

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

document.body.append(
  h("header", { class: "top" },
    h("div", {}, h("h1", {}, "stagemap"), h("p", {}, "Typed, staged map styles on Effect, compiled to MapLibre. A proof of concept.")),
    nav),
  main)
addEventListener("hashchange", route)
route()
