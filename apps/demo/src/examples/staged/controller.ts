// Wiring the staged style to the app.
import { Compile, Runtime, Source, Theme } from "@stagemap/style"
import * as Effect from "effect/Effect"
import * as maplibregl from "maplibre-gl"
import type { Controller, Picked } from "../controller.ts"
import { palettes, type ThemeName } from "../palettes.ts"
import { accessible } from "./kit.ts"
import { routes, selectedRoute, StopStatus, stops } from "./model.ts"
import { transit } from "./style.ts"

export type Visibility = "paint" | "filter"

const build = (theme: ThemeName, wide: boolean, visibleWhen: Visibility = "paint") =>
  Compile.compile(wide ? transit.pipe(accessible) : transit, { transition: { duration: 0, delay: 0 }, visibleWhen }).pipe(
    Effect.provideService(Theme.Theme, palettes[theme]),
    Effect.runSync
  )

export const createStaged = (
  container: HTMLElement,
  init: { center: [number, number]; zoom: number; fadeDuration?: number },
  visibility: Visibility = "paint"
): Controller & { setVisibility(v: Visibility): void } => {
  let theme: ThemeName = "light"
  let wide = false
  let hovered: string | null = null
  let selected: string | null = null
  let onPick: (p: Picked | null) => void = () => {}

  const compiled = build(theme, wide, visibility)
  const map = new maplibregl.Map({ container, style: compiled.spec, ...init })
  const live = Runtime.attach(map, compiled)

  // Hover and selection share one status per stop; this is its whole state machine.
  const statusOf = (id: string) =>
    id === selected ? StopStatus.Selected : id === hovered ? StopStatus.Hovered : StopStatus.Idle
  const refresh = (...ids: Array<string | null>) => {
    for (const id of ids) if (id) live.setStatus(stops, id, statusOf(id))
  }

  map.on("mousemove", "stop-dots", (e) => {
    // stops hidden by visibleWhen are still in the tiles; ask the style whether this one is visible
    const f = e.features?.find((f) => live.isVisible("stop-dots", f.properties))
    controller.hoverStop(f ? String(f.id) : null)
    map.getCanvas().style.cursor = f ? "pointer" : ""
  })
  map.on("mouseleave", "stop-dots", () => controller.hoverStop(null))
  map.on("click", "stop-dots", (e) => {
    const f = e.features?.find((f) => live.isVisible("stop-dots", f.properties))
    if (!f) return
    const stop = Source.decode(stops, f.properties) // checked by the same Schema
    controller.selectStop(stop.id)
    onPick({ name: stop.name, riders: stop.riders, capacity: stop.capacity })
  })

  const controller: Controller & { setVisibility(v: Visibility): void } = {
    map,
    setData(net) {
      live.setData(routes, net.routes)
      live.setData(stops, net.stops)
    },
    selectRoute(route) {
      live.setState(selectedRoute, route) // repaint only; see compiled.report
    },
    hoverStop(id) {
      const prev = hovered
      hovered = id
      refresh(prev, id)
    },
    selectStop(id) {
      const prev = selected
      selected = id
      refresh(prev, id)
    },
    setTheme(name) {
      theme = name
      live.restyle(build(theme, wide, visibility))
    },
    setWide(next) {
      wide = next
      live.restyle(build(theme, wide, visibility))
    },
    /** Same style, other compile strategy for visibleWhen. */
    setVisibility(next: Visibility) {
      visibility = next
      live.restyle(build(theme, wide, visibility))
    },
    onPick(f) {
      onPick = f
    }
  }
  return controller
}

export { build as compileStaged }
