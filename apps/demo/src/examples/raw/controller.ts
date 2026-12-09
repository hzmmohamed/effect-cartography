// Wiring the hand-written style to the app.
import * as maplibregl from "maplibre-gl"
import type { GeoJSONSource } from "maplibre-gl"
import type { Network } from "../../data.ts"
import { palettes, type ThemeName } from "../palettes.ts"
import { rawStyle } from "./style.ts"
import type { Controller, Picked } from "../controller.ts"

export const createRaw = (container: HTMLElement, init: { center: [number, number]; zoom: number; fadeDuration?: number }): Controller => {
  let theme: ThemeName = "light"
  const options = { route: null as string | null, wide: false }
  let hovered: string | number | undefined
  let onPick: (p: Picked | null) => void = () => {}

  const map = new maplibregl.Map({ container, style: rawStyle(palettes[theme], options), ...init })

  // Easy to forget: setStyle(diff) compares against the live sources, so the
  // empty `data` in rawStyle() would wipe the loaded GeoJSON. Carry it over.
  const restyle = () =>
    map.setStyle(rawStyle(palettes[theme], options), {
      diff: true,
      transformStyle: (prev, next) => (prev ? { ...next, sources: prev.sources } : next)
    })

  map.on("mousemove", "stop-dots", (e) => {
    const id = e.features?.[0]?.id
    if (hovered !== undefined) map.setFeatureState({ source: "stops", id: hovered }, { hover: false })
    hovered = id
    if (id !== undefined) map.setFeatureState({ source: "stops", id }, { hover: true })
    map.getCanvas().style.cursor = "pointer"
  })
  map.on("mouseleave", "stop-dots", () => {
    if (hovered !== undefined) map.setFeatureState({ source: "stops", id: hovered }, { hover: false })
    hovered = undefined
    map.getCanvas().style.cursor = ""
  })
  map.on("click", "stop-dots", (e) => {
    const p = e.features?.[0]?.properties
    if (!p) return
    // properties come back untyped; the cast is a promise, not a check
    controller.selectStop(p.id as string)
    onPick({ name: p.name as string, riders: p.riders as number, capacity: p.capacity as number })
  })

  const controller: Controller = {
    map,
    setData(net) {
      ;(map.getSource("routes") as GeoJSONSource).setData({ type: "FeatureCollection", features: net.routes.map((f) => ({ type: "Feature", ...f })) as any })
      ;(map.getSource("stops") as GeoJSONSource).setData({ type: "FeatureCollection", features: net.stops.map((f) => ({ type: "Feature", ...f })) as any })
    },
    selectRoute(route) {
      options.route = route
      const filter = route ? ["==", ["get", "route"], route] : null
      for (const id of ["route-casing", "route-lines", "stop-dots", "stop-labels"]) map.setFilter(id, filter as any)
    },
    hoverStop(id) {
      if (hovered !== undefined) map.setFeatureState({ source: "stops", id: hovered }, { hover: false })
      hovered = id ?? undefined
      if (id) map.setFeatureState({ source: "stops", id }, { hover: true })
    },
    selectStop(id) {
      map.setFilter("stop-selected", ["==", ["get", "id"], id ?? ""])
    },
    setTheme(name) {
      theme = name
      restyle()
    },
    setWide(wide) {
      options.wide = wide
      restyle()
    },
    onPick(f) {
      onPick = f
    }
  }
  return controller
}
