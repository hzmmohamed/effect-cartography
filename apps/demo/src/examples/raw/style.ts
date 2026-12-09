// Hand-written MapLibre style JSON — the way it's usually done.
import type { StyleSpecification } from "maplibre-gl"
import type { palettes } from "../palettes.ts"

type Palette = (typeof palettes)["light" | "dark"]

export interface RawOptions {
  readonly route: string | null // filter state has to live in the style function too,
  readonly wide: boolean //        or setStyle() would reset it
}

const LOAD = ["/", ["get", "riders"], ["get", "capacity"]] // repeated where needed

export const rawStyle = (p: Palette, o: RawOptions): StyleSpecification => {
  const routeFilter = o.route ? ["==", ["get", "route"], o.route] : true
  const w = o.wide ? 1.5 : 1
  const modeColor = ["match", ["get", "mode"], "metro", p.accent, "bus", p.ink, p.muted]
  return {
    version: 8,
    glyphs: "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
    transition: { duration: 0, delay: 0 },
    sources: {
      routes: { type: "geojson", data: { type: "FeatureCollection", features: [] }, promoteId: "id" },
      stops: { type: "geojson", data: { type: "FeatureCollection", features: [] }, promoteId: "id" }
    },
    layers: [
      { id: "paper", type: "background", paint: { "background-color": p.paper } },
      {
        id: "route-casing",
        type: "line",
        source: "routes",
        filter: routeFilter as any,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": p.halo,
          // zoom must be the top-level input, so the multiplier is written into every stop
          "line-width": ["interpolate", ["linear"], ["zoom"], 10, 4 * w, 16, 12 * w]
        }
      },
      {
        id: "route-lines",
        type: "line",
        source: "routes",
        filter: routeFilter as any,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": modeColor as any,
          "line-width": ["interpolate", ["linear"], ["zoom"], 10, 2 * w, 16, 7 * w]
        }
      },
      {
        id: "stop-dots",
        type: "circle",
        source: "stops",
        filter: routeFilter as any, // changing this re-tiles the source
        paint: {
          "circle-radius": [
            "interpolate", ["linear"], ["zoom"],
            10, ["*", 1.5, ["+", 0.5, ["min", ["max", LOAD, 0], 1.5]]],
            16, ["*", 6, ["+", 0.5, ["min", ["max", LOAD, 0], 1.5]]]
          ] as any,
          "circle-color": [
            "case",
            ["boolean", ["feature-state", "hover"], false], p.accent,
            [">", LOAD, 1], p.warning,
            modeColor
          ] as any,
          "circle-stroke-color": p.halo,
          "circle-stroke-width": ["case", ["boolean", ["feature-state", "hover"], false], 2, 0.5]
        }
      },
      {
        id: "stop-selected", // a second layer + setFilter is the usual "selected" pattern
        type: "circle",
        source: "stops",
        filter: ["==", ["get", "id"], ""],
        paint: {
          "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 6, 16, 14],
          "circle-color": "rgba(0,0,0,0)",
          "circle-stroke-color": p.accent,
          "circle-stroke-width": 3
        }
      },
      {
        id: "stop-labels",
        type: "symbol",
        source: "stops",
        minzoom: 14,
        filter: routeFilter as any,
        layout: {
          "text-field": ["get", "name"],
          "text-font": ["Open Sans Semibold"],
          "text-size": 11,
          "text-offset": [0, 1.2],
          "text-anchor": "top"
        },
        paint: { "text-color": p.ink, "text-halo-color": p.halo, "text-halo-width": 1.5 }
      }
    ]
  }
}
