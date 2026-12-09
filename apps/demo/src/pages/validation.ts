import { Compile, Runtime, Validation } from "@stagemap/style"
import * as Cause from "effect/Cause"
import * as Exit from "effect/Exit"
import * as maplibregl from "maplibre-gl"
import validationSrc from "../../../../packages/style/src/Validation.ts?raw"
import { center } from "../data.ts"
import loaderSrc from "../examples/live/loader.ts?raw"
import { produce, tick } from "../examples/live/loader.ts"
import { palettes } from "../examples/palettes.ts"
import vehiclesSrc from "../examples/live/vehicles.ts?raw"
import { fleet, vehicleStyle } from "../examples/live/vehicles.ts"
import { files, h, ms } from "../ui/dom.ts"

const PERIOD = 100 // ms: a 10 Hz feed
const WINDOW = 20 // ticks in the rolling means

type LevelKey = "full" | "sampled-1" | "sampled-10" | "hash" | "trusted"
const levels: Record<LevelKey, { label: string; make: (tick: number) => Validation.Level; what: string }> = {
  full: { label: "Full", make: () => Validation.Full, what: "every record, Schema.is" },
  "sampled-10": { label: "Sampled 10%", make: (t) => Validation.Sampled({ rate: 0.1, seed: t }), what: "a new 10% sample each tick (seed = tick)" },
  "sampled-1": { label: "Sampled 1%", make: (t) => Validation.Sampled({ rate: 0.01, seed: t }), what: "a new 1% sample each tick (seed = tick)" },
  hash: { label: "HashMatch", make: () => Validation.HashMatch, what: "nothing if the producer's schema hash matches; else Full" },
  trusted: { label: "Trusted", make: () => Validation.Trusted, what: "nothing" }
}

export const validationPage = () => {
  const s = { level: "full" as LevelKey, n: 1_000, build: "current" as "current" | "stale", running: true }
  const mapEl = h("div", { class: "map map-tall" })
  const stat = (label: string) => {
    const value = h("strong", {}, "—")
    return { value, el: h("div", { class: "stat" }, h("span", {}, label), value) }
  }
  const sValidate = stat("validation / tick")
  const sTotal = stat("load / tick")
  const sFeed = stat("feed / tick (simulated server)")
  const sChecked = stat("records checked / tick")
  const sDropped = stat("ticks dropped")
  const budget = h("span", { class: "bar bar-staged" })
  const budgetLoad = h("span", { class: "bar bar-raw" })
  const verdict = h("div", { class: "log val-verdict" }, "—")
  const events = h("ol", { class: "val-events" })

  let fl = fleet(s.n)
  let tickNo = 0
  let dropped = 0
  let injectNext = false
  const recent: Array<{ v: number; t: number; f: number; c: number }> = []
  let live: Runtime.Live | undefined

  const log = (cls: string, ...msg: Array<string | Node>) => {
    events.prepend(h("li", { class: cls }, h("span", { class: "muted" }, `tick ${tickNo} · ${levels[s.level].label} · `), ...msg))
    while (events.children.length > 8) events.lastChild!.remove()
  }

  const runTick = () => {
    const t0 = performance.now()
    const rows = fl.tick()
    let bad: number | undefined
    if (injectNext) {
      injectNext = false
      bad = Math.floor(Math.random() * rows.length)
      const f = rows[bad]!
      rows[bad] = { ...f, properties: { ...f.properties, speed: "fast" as unknown as number } } // a producer bug, smuggled past the types
    }
    const payload: unknown = produce(rows, s.build)
    const feedMs = performance.now() - t0
    const result = tick(live!, payload, levels[s.level].make(tickNo))
    tickNo++

    if (Exit.isSuccess(result)) {
      const r = result.value
      recent.push({ v: r.ms, t: r.totalMs, f: feedMs, c: r.checked })
      verdict.replaceChildren(h("strong", {}, "loaded"), ` · ${r.check === "none" ? "no check" : `${r.checked.toLocaleString()} of ${r.total.toLocaleString()} checked with ${r.check}`}`,
        r.fellBack ? h("span", { class: "val-fallback" }, ` · fell back to Full: ${r.fellBack}`) : "")
      if (bad !== undefined)
        log("val-slipped", h("strong", {}, "accepted"), ` · the bad record #${bad} (speed: "fast") reached MapLibre`,
          r.check === "none" ? (r.fellBack ? "" : " · nothing was checked") : ` · it wasn't among the ${r.checked.toLocaleString()} records checked`,
          ". Its radius expression fails for that feature and MapLibre quietly falls back to the default.")
    } else {
      const err = Cause.squash(result.cause)
      const e = err instanceof Validation.DataError ? err : undefined
      verdict.replaceChildren(h("strong", { class: "val-rejected" }, "rejected"), " · the map keeps the previous positions")
      log("val-caught", h("strong", {}, "rejected"), e
        ? ` · record #${e.index}: ${e.message.split("\n")[0]} ${e.message.split("\n")[1]?.trim() ?? ""} (${e.failed} of ${e.checked.toLocaleString()} checked failed)`
        : ` · ${String(err)}`)
    }
    if (recent.length > WINDOW) recent.shift()
    const mean = (k: "v" | "t" | "f" | "c") => recent.reduce((a, x) => a + x[k], 0) / Math.max(1, recent.length)
    sValidate.value.textContent = `${mean("v").toFixed(2)} ms`
    sTotal.value.textContent = `${mean("t").toFixed(1)} ms`
    sFeed.value.textContent = `${ms(mean("f"))} ms`
    sChecked.value.textContent = Math.round(mean("c")).toLocaleString()
    sDropped.value.textContent = dropped.toLocaleString()
    budget.style.width = `${Math.min(100, (mean("v") / PERIOD) * 100)}%`
    budgetLoad.style.width = `${Math.min(100, ((mean("t") - mean("v")) / PERIOD) * 100)}%`
  }

  /** A 10 Hz loop that counts the ticks it couldn't keep up with instead of queueing them. */
  let next = 0
  const loop = () => {
    const now = performance.now()
    if (!s.running || root.hidden || document.hidden) {
      next = now + PERIOD
    } else {
      const late = Math.floor((now - next) / PERIOD)
      if (late > 0) {
        dropped += late
        next += late * PERIOD
      }
      runTick()
      next += PERIOD
    }
    setTimeout(loop, Math.max(0, next - performance.now()))
  }

  const reset = () => {
    recent.length = 0
    dropped = 0
  }
  const select = <K extends string>(options: ReadonlyArray<readonly [K, string]>, current: K, on: (k: K) => void, name: string) =>
    h("select", { "aria-label": name, onchange: (e) => on((e.target as HTMLSelectElement).value as K) },
      ...options.map(([k, label]) => h("option", { value: k, selected: k === current }, label)))
  const pauseBtn = h("button", { "aria-pressed": "false", onclick: () => {
    s.running = !s.running
    pauseBtn.setAttribute("aria-pressed", String(!s.running))
    pauseBtn.textContent = s.running ? "Pause" : "Resume"
  } }, "Pause")

  const controls = h("div", { class: "controls" },
    select(Object.entries(levels).map(([k, l]) => [k as LevelKey, `Validation: ${l.label}`] as const), s.level, (k) => {
      s.level = k
      reset()
      log("", `switched: checks ${levels[k].what}`)
    }, "validation level"),
    select([[1_000, "1k"], [10_000, "10k"], [50_000, "50k"]].map(([n, l]) => [String(n), `${l} vehicles`] as const), String(s.n), (n) => {
      s.n = Number(n)
      fl = fleet(s.n)
      reset()
    }, "vehicles"),
    select([["current", "Producer: same build"], ["stale", "Producer: older build"]] as const, s.build, (b) => {
      s.build = b
      reset()
    }, "producer"),
    pauseBtn,
    h("button", { class: "val-inject", onclick: () => (injectNext = true) }, "Inject a bad record"))

  const root = h("div", { class: "page" },
    h("div", { class: "intro" },
      h("h2", {}, "Validation levels: how much to check data on its way in"),
      h("p", {}, "The style is type-checked whatever you choose. What this page varies is the runtime check on data that arrives as unknown: a socket, a fetch, a worker. ",
        "Checking costs about 0.2 µs per record, which is lost in a one-off 700 ms MapLibre load of 50k stops but is a real slice of a 100 ms budget when 50k vehicles update ten times a second. ",
        "The level is an Effect service, so the call site (Runtime.load) never changes: development provides Full, production can provide a sample or trust a matching schema hash.")),
    controls,
    h("div", { class: "two" },
      h("div", {},
        mapEl,
        h("div", { class: "stats" }, sValidate.el, sTotal.el, sChecked.el, sDropped.el, sFeed.el),
        h("div", { class: "budget", title: "share of the 100 ms tick" },
          h("span", { class: "muted" }, "of the 100 ms tick:"),
          h("span", { class: "budget-track" }, budget, budgetLoad),
          h("span", { class: "legend" }, h("span", { class: "sw sw-staged" }), "validation", h("span", { class: "sw sw-raw" }), "derivations + setData")),
        verdict,
        events,
        h("p", { class: "muted small" }, "“load” is everything on the main thread from the payload to MapLibre's setData call. MapLibre then re-tiles in its worker, which isn't counted here; at 50k vehicles that, not validation, is what limits the frame rate. A dropped tick is one the 10 Hz loop started more than a period late.")),
      h("div", {},
        h("h3", {}, "The code"),
        files([
          { name: "loader.ts", src: loaderSrc },
          { name: "vehicles.ts", src: vehiclesSrc },
          { name: "Validation.ts", src: validationSrc, note: "library" }
        ]))),
    h("h3", {}, "What each level does with a bad record"),
    h("table", {},
      h("thead", {}, h("tr", {}, ...["level", "checks", "a bad record", "use it for"].map((t) => h("th", {}, t)))),
      h("tbody", {}, ...[
        ["Full", "every record with Schema.is (decode if the Schema transforms)", "rejected, with its index and the Schema's message; the map keeps its last good data", "development, and any feed you don't control"],
        ["Sampled", "about rate × n records, chosen by seed; a new seed each tick covers every record over time", "rejected if sampled, otherwise accepted; at 1% a single bad record gets through ~99% of ticks", "catching systematic drift (a renamed field breaks every record) cheaply"],
        ["HashMatch", "nothing when the envelope's hash equals ours; every record otherwise", "accepted from a matching producer: the hash vouches for the Schema, not for each value. A stale producer gets Full", "a producer you deploy, typed against the same Schema"],
        ["Trusted", "nothing (the payload's shape still is)", "accepted", "rows built by your own typed code: prefer setDataUnchecked"]
      ].map((r) => h("tr", {}, ...r.map((c, i) => h("td", {}, i === 0 ? h("strong", {}, c) : c)))))))

  const mount = () => {
    const compiled = Compile.compileSync(vehicleStyle, palettes.light, { transition: { duration: 0, delay: 0 } })
    const map = new maplibregl.Map({ container: mapEl, style: compiled.spec, center: [center[0], center[1]], zoom: 11, fadeDuration: 0 })
    ;(window as any).__validationMap = map
    new ResizeObserver(() => map.resize()).observe(mapEl)
    live = Runtime.attach(map, compiled)
    map.once("load", () => {
      map.resize()
      next = performance.now()
      loop()
    })
  }
  return { root, mount }
}
