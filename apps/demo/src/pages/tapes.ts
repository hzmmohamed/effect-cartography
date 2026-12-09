// Tapes: record a session on a real map, replay it with a scrubber, fork it at
// the scrubber, and compare the map calls it makes on the web and native
// targets. Then the demo style's device budget.
import { Recorder, Runtime, Tape } from "@stagemap/style"
import tapeSrc from "../../../../packages/style/src/Tape.ts?raw"
import budgetSrc from "../../../../packages/style/src/Budget.ts?raw"
import * as maplibregl from "maplibre-gl"
import { center, routeIds } from "../data.ts"
import type { ThemeName } from "../examples/palettes.ts"
import { budgetView } from "../tapes/budget-view.ts"
import { compileFor, demoTape, libraryFor, network, routes, STOPS, stops, targets } from "../tapes/session.ts"
import { selectedRoute, StopStatus } from "../examples/staged/model.ts"
import sessionSrc from "../tapes/session.ts?raw"
import { files, h } from "../ui/dom.ts"
import pageSrc from "./tapes.ts?raw"
import "../tapes/tapes.css"

type Logs = ReadonlyArray<Tape.FrameLog>

const clip = (s: string, n = 140) => (s.length > n ? `${s.slice(0, n)}…` : s)
const opsAt = (logs: Logs, frame: number) => logs.find((l) => l.frame === frame)?.ops ?? []

export const tapesPage = () => {
  const net = network()
  const webLib = libraryFor(targets.web)
  const nativeLib = libraryFor(targets.native)
  const ui = {
    tape: demoTape() as Tape.Tape,
    web: [] as Logs,
    native: [] as Logs,
    forkLogs: undefined as Logs | undefined,
    divergence: -1,
    frame: 0,
    theme: "light" as ThemeName,
    selected: undefined as string | undefined,
    session: undefined as Tape.Session | undefined,
    map: undefined as maplibregl.Map | undefined,
    live: undefined as Runtime.Live | undefined
  }

  const status = h("div", { class: "log", "data-tape-status": "" }, "—")
  const scrub = h("input", { type: "range", min: "0", max: "0", value: "0", "aria-label": "frame", disabled: true })
  const frameLabel = h("strong", { "data-frame": "" }, "frame 0")
  const diff = h("tbody", {})
  const forkOut = h("div", { class: "log", "data-fork": "" }, "Fork the tape at the scrubber to see where it diverges.")
  const tapeText = h("pre", { class: "code tape-json" })
  const mapEl = h("div", { class: "map" })

  // ── the map, and the tape's view of it ───────────────────────────────────
  const mapTarget = (): Tape.Target => ({
    live: ui.live!,
    library: webLib,
    camera: (c) => ui.map!.jumpTo({ center: [c.lng, c.lat], zoom: c.zoom })
  })

  /** Put the live map where frame `frame` of the tape leaves it. */
  const seek = (frame: number) => {
    if (!ui.live) return
    for (const e of Tape.seek(ui.tape, frame, webLib)) Tape.apply(mapTarget(), e)
  }

  // ── replay into recorders: one golden log per target ─────────────────────
  const analyse = () => {
    ui.web = Tape.golden(ui.tape, webLib)
    ui.native = Tape.golden(ui.tape, nativeLib)
    ui.forkLogs = undefined
    scrub.max = String(Math.max(0, ui.tape.frames - 1))
    scrub.disabled = false
    tapeText.textContent = Tape.encode(ui.tape)
    const n = (l: Logs) => l.reduce((s, f) => s + f.ops.length, 0)
    const differ = new Set([...ui.web, ...ui.native].map((l) => l.frame)).size
    const differing = [...new Set([...ui.web, ...ui.native].map((l) => l.frame))].filter((f) => JSON.stringify(opsAt(ui.web, f)) !== JSON.stringify(opsAt(ui.native, f))).length
    status.replaceChildren(
      h("strong", {}, `${ui.tape.frames} frames, ${ui.tape.events.length} events, ${Tape.encode(ui.tape).length} bytes`),
      ` · web ${n(ui.web)} calls, native ${n(ui.native)} calls · ${differing} of ${differ} active frames differ between them`)
    render()
  }

  const render = () => {
    frameLabel.textContent = `frame ${ui.frame} (${(ui.frame / ui.tape.hz).toFixed(2)} s)`
    const frames = [...new Set([...ui.web, ...ui.native].map((l) => l.frame))].sort((a, b) => a - b)
    diff.replaceChildren(...frames.map((f) => {
      const input = (ui.web.find((l) => l.frame === f) ?? ui.native.find((l) => l.frame === f))!.input
      const w = opsAt(ui.web, f)
      const n = opsAt(ui.native, f)
      const same = JSON.stringify(w) === JSON.stringify(n)
      return h("tr", { "data-row": String(f), class: [f > ui.frame ? "future" : "", f === ui.frame ? "current" : "", same ? "" : "differs"].join(" ") },
        h("td", {}, String(f)),
        h("td", {}, ...input.map((i) => h("div", {}, h("code", {}, clip(i, 80))))),
        h("td", { "data-target": "web" }, ...w.map((o) => h("div", {}, h("code", {}, clip(o))))),
        h("td", { "data-target": "native" }, ...n.map((o) => h("div", {}, h("code", {}, clip(o))))))
    }))
  }

  scrub.addEventListener("input", () => {
    ui.frame = Number(scrub.value)
    seek(ui.frame)
    render()
  })

  // ── recording ────────────────────────────────────────────────────────────
  const loop = () => {
    if (!ui.session) return
    ui.session.tick()
    status.replaceChildren(h("strong", {}, "recording"), ` · frame ${ui.session.frames} · ${ui.session.tape().events.length} events`)
    requestAnimationFrame(loop)
  }

  const recordBtn = h("button", {
    "data-action": "record",
    onclick: () => {
      if (ui.session) {
        ui.tape = ui.session.tape()
        ui.session = undefined
        recordBtn.textContent = "● Record"
        ui.frame = ui.tape.frames - 1
        scrub.value = String(ui.frame)
        analyse()
        return
      }
      seek(-1) // back to the start style, initial state and statuses
      ui.theme = "light"
      ui.selected = undefined
      ui.session = Tape.record(ui.live!, { library: webLib, start: "light", camera: mapTarget().camera! })
      // a tape carries its data by reference, so it starts by loading it
      ui.session.setDataUnchecked(routes, net.routes, `routes@${STOPS}`)
      ui.session.setDataUnchecked(stops, net.stops, `stops@${STOPS}`)
      recordBtn.textContent = "■ Stop"
      scrub.disabled = true
      requestAnimationFrame(loop)
    }
  }, "● Record")

  /** While recording, controls go to the session; otherwise they are ignored (the tape is the source of truth). */
  const send = (f: (s: Tape.Session) => void) => ui.session && f(ui.session)

  const routeSel = h("select", {
    "aria-label": "route",
    onchange: (e) => send((s) => s.setState(selectedRoute, (e.target as HTMLSelectElement).value || null))
  }, h("option", { value: "" }, "All routes"), ...routeIds.slice(0, 6).map((r) => h("option", { value: r }, r)))

  const themeBtn = h("button", {
    "data-action": "theme",
    onclick: () => send((s) => {
      ui.theme = ui.theme === "light" ? "dark" : "light"
      s.restyle(compileFor(targets.web, ui.theme), ui.theme)
    })
  }, "Theme")

  const select = (id: string) => send((s) => {
    if (ui.selected && ui.selected !== id) s.setStatus(stops, ui.selected, StopStatus.Idle)
    ui.selected = ui.selected === id ? undefined : id
    s.setStatus(stops, id, ui.selected ? StopStatus.Selected : StopStatus.Idle)
  })
  const selectBtn = h("button", { "data-action": "select", onclick: () => select(net.stops[3]!.properties.id) }, `Select ${net.stops[3]!.properties.id}`)

  // ── forking ──────────────────────────────────────────────────────────────
  const forkSel = h("select", { "aria-label": "fork event" },
    ...routeIds.slice(0, 6).map((r) => h("option", { value: r }, `setState(selectedRoute, "${r}")`)),
    h("option", { value: "dark" }, "restyle → dark"))
  const forkBtn = h("button", {
    "data-action": "fork",
    onclick: () => {
      const at = ui.frame
      const v = forkSel.value
      const event: Tape.Event = v === "dark"
        ? { _tag: "Restyle", ref: "dark", hash: Tape.hashStyle(compileFor(targets.web, "dark")), target: targets.web.name }
        : { _tag: "SetState", key: "selectedRoute", value: v }
      const forked = Tape.fork(ui.tape, at, [{ frame: at, event }, ...ui.tape.events.filter((e) => e.frame >= at)])
      const logs = Tape.golden(forked, webLib)
      ui.divergence = Tape.firstDivergence(ui.web, logs)
      const before = opsAt(ui.web, ui.divergence)
      const after = opsAt(logs, ui.divergence)
      forkOut.replaceChildren(
        h("strong", { "data-divergence": String(ui.divergence) }, ui.divergence < 0 ? "no divergence" : `diverges at frame ${ui.divergence}`),
        ` (cut at ${at}) · web calls there: ${before.length} in the recording, ${after.length} in the fork`,
        h("ol", { class: "ops" }, ...after.map((o) => h("li", {}, h("code", {}, clip(o))))))
    }
  }, "Fork here")

  const demoBtn = h("button", {
    "data-action": "demo",
    onclick: () => {
      ui.tape = demoTape()
      ui.frame = ui.tape.frames - 1
      scrub.value = String(ui.frame)
      analyse()
      seek(ui.frame)
    }
  }, "Load the demo tape")

  const root = h("div", { class: "page" },
    h("div", { class: "intro" },
      h("h2", {}, "Tapes: a session you can replay, fork and diff"),
      h("p", {}, "Time is a frame counter. Every change to the map (",
        h("code", {}, "setState"), ", ", h("code", {}, "setStatus"), ", data by reference, ", h("code", {}, "restyle"),
        " by compiled-style hash, camera) is an event that lands at the next frame start, in order, as PocketJS delivers effects. Recording and replay run the same code, so a replay makes the same map calls in the same frames. Replayed on a ",
        h("code", {}, "Recorder"), " for each target, a tape answers \"which MapLibre calls does this session make here, and there\"; forked at a frame, it shows the first frame that changes.")),
    h("div", { class: "controls" }, recordBtn, routeSel, selectBtn, themeBtn, demoBtn,
      h("span", { class: "hint" }, "Record, then use the controls, pan or zoom the map; Stop. The controls only act while recording.")),
    h("div", { class: "tape-grid" },
      h("section", { class: "pane" }, mapEl, status),
      h("section", { class: "pane" },
        h("div", { class: "scrub" }, frameLabel, scrub),
        h("div", { class: "controls" }, forkSel, forkBtn),
        forkOut,
        h("details", {}, h("summary", {}, "The tape (wire form)"), tapeText))),
    h("h3", {}, "Map calls per frame: web vs native"),
    h("p", { class: "muted" }, `${targets.web.name} against ${targets.native.name}. Rows where the two differ are marked; rows after the scrubber are dimmed.`),
    h("div", { class: "diff-wrap" },
      h("table", { class: "diff" },
        h("thead", {}, h("tr", {}, h("th", {}, "frame"), h("th", {}, "input"), h("th", {}, "web"), h("th", {}, "native"))),
        diff)),
    h("h2", {}, "Device budget"),
    budgetView(),
    h("h3", {}, "The code"),
    files([
      { name: "Tape.ts", src: tapeSrc },
      { name: "Budget.ts", src: budgetSrc },
      { name: "session.ts", src: sessionSrc, note: "the demo tape" },
      { name: "tapes.ts", src: pageSrc, note: "this page" }
    ]))

  const mount = () => {
    const start = compileFor(targets.web, "light")
    const map = new maplibregl.Map({ container: mapEl, style: start.spec, center: [center[0], center[1]], zoom: 11.5 })
    ui.map = map
    new ResizeObserver(() => map.resize()).observe(mapEl)
    map.once("load", () => {
      ui.live = Runtime.attach(map, start)
      ui.live.setData(routes, net.routes)
      ui.live.setData(stops, net.stops)
      map.on("moveend", (e) => {
        // only moves the user made: replays move the map too
        if (!("originalEvent" in e) || !e.originalEvent) return
        const c = map.getCenter()
        send((s) => s.camera({ lng: c.lng, lat: c.lat, zoom: map.getZoom() }))
      })
      map.on("mousemove", "stop-dots", (e) => send((s) => s.pointer("move", e.point.x, e.point.y)))
      map.on("click", "stop-dots", (e) => {
        const id = e.features?.[0]?.properties?.["id"]
        if (typeof id !== "string") return
        send((s) => s.pointer("down", e.point.x, e.point.y))
        select(id)
      })
      analyse()
    })
    ;(window as unknown as { __tapes: unknown }).__tapes = { map, ui, Recorder } // for scripts/smoke-tapes.ts
  }
  return { root, mount }
}
