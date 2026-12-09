// Wiring the split style to a map: pick where tiles are made and how much they carry.
import { Compile, Runtime, Split } from "@stagemap/style"
import { Http, Protocol, TileService, Vector, Worker as TileWorker } from "@stagemap/tiles"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import type { StyleSpecification } from "maplibre-gl"
import * as maplibregl from "maplibre-gl"
import { generate } from "../data.ts"
import { palettes, type ThemeName } from "../examples/palettes.ts"
import { routes, selectedRoute, stops } from "../examples/staged/model.ts"
import { catalog } from "./catalog.ts"
import { onServer, style } from "./style.ts"

/** Where tiles are made. `geojson` is the baseline: GeoJSON sources, MapLibre's own worker, no tile service. */
export type Placement = "main" | "worker" | "http" | "geojson"
export type Tier = TileService.Tier

export interface Config {
  readonly placement: Placement
  readonly tier: Tier
  /** Stop count: every placement generates the same seeded network from it. */
  readonly dataset: number
  readonly theme: ThemeName
}

// ── one TileService per placement, each behind its own protocol ─────────────

const layers: Record<Exclude<Placement, "geojson">, () => Layer.Layer<TileService.TileService>> = {
  main: () => TileService.local(catalog),
  worker: () => TileWorker.layer(() => new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })),
  http: () => Http.layer("/tiles")
}

const runtimes = new Map<Placement, ManagedRuntime.ManagedRuntime<TileService.TileService, never>>()
const listeners = new Set<(e: Protocol.TileEvent) => void>()

/** Raw tiles carry no derived fields: the bridge computes these on the main thread. */
const clientDerivations = { stops: Compile.compileSync(style, palettes.light).sources.get("stops")!.derivations }

const runtime = (placement: Exclude<Placement, "geojson">) => {
  let rt = runtimes.get(placement)
  if (!rt) {
    rt = ManagedRuntime.make(layers[placement]())
    runtimes.set(placement, rt)
    const r = rt
    Protocol.register(maplibregl, {
      scheme: `stagemap-${placement}`,
      run: (effect, signal) => r.runPromise(effect, { signal }),
      onTile: (e) => listeners.forEach((l) => l(e)),
      clientDerivations: () => clientDerivations
    })
  }
  return rt
}

/** Build the tile index for a dataset and tier ahead of time (it's per dataset, not per map). */
export const warm = async (placement: Placement, dataset: number, tier: Tier): Promise<number> => {
  if (placement === "geojson") return 0
  const t0 = performance.now()
  await runtime(placement).runPromise(Effect.forEach(["stops", "routes"], (source) =>
    TileService.getTile({ dataset: String(dataset), source, z: 0, x: 0, y: 0, tier })))
  return performance.now() - t0
}

// ── the style for a config ───────────────────────────────────────────────────

export const compileFor = (c: Config): Compile.Compiled => {
  const compiled = Compile.compileSync(c.tier === "prestyled" && c.placement !== "geojson" ? onServer.client : style, palettes[c.theme], {
    transition: { duration: 0, delay: 0 }
  })
  if (c.placement === "geojson") return compiled
  const url = (source: string) => `stagemap-${c.placement}://${source}/{z}/{x}/{y}?tier=${c.tier}&dataset=${c.dataset}`
  return Vector.vectorize(compiled, {
    stops: { url: url("stops"), layers: ["stops", "stop-clusters"], maxzoom: 14 },
    routes: { url: url("routes"), layers: ["routes"], maxzoom: 14 }
  })
}

export const clientCost = (c: Config) => Split.clientCost(compileFor(c).spec)

// ── a map bound to one config ────────────────────────────────────────────────

export interface SplitMap {
  readonly map: maplibregl.Map
  readonly config: Config
  /** Tile events since the last `resetTiles`. */
  readonly tiles: ReadonlyArray<Protocol.TileEvent>
  resetTiles(): void
  setTheme(theme: ThemeName): void
  selectRoute(route: string | null): void
  spec(): StyleSpecification
  dispose(): void
}

export const createSplitMap = (
  container: HTMLElement,
  init: { center: [number, number]; zoom: number; fadeDuration?: number },
  config: Config
): SplitMap => {
  let current = config
  let compiled = compileFor(config)
  if (config.placement !== "geojson") runtime(config.placement)
  const tiles: Array<Protocol.TileEvent> = []
  const listen = (e: Protocol.TileEvent) => tiles.push(e)
  listeners.add(listen)

  const map = new maplibregl.Map({ container, style: compiled.spec as StyleSpecification, ...init })
  const live = Runtime.attach(map, compiled)
  if (config.placement === "geojson") {
    map.once("load", () => {
      const net = generate(config.dataset)
      live.setData(routes, net.routes)
      live.setData(stops, net.stops)
    })
  }

  // Status stays on the client: hover is feature-state, whatever the tier.
  const target = (id: string | number) =>
    config.placement === "geojson" ? { source: "stops", id } : { source: "stops", sourceLayer: "stops", id }
  let hovered: string | number | undefined
  map.on("mousemove", "stop-dots", (e) => {
    const id = e.features?.[0]?.id
    if (id === hovered) return
    if (hovered !== undefined) map.setFeatureState(target(hovered), { status: "Idle" })
    hovered = id
    if (id !== undefined) map.setFeatureState(target(id), { status: "Hovered" })
  })

  return {
    map,
    get config() {
      return current
    },
    get tiles() {
      return tiles
    },
    resetTiles: () => {
      tiles.length = 0
    },
    setTheme(theme) {
      current = { ...current, theme }
      compiled = compileFor(current)
      live.restyle(compiled) // tiled sources are unchanged in the new spec: nothing is refetched
    },
    selectRoute(route) {
      live.setState(selectedRoute, route)
    },
    spec: () => compiled.spec as StyleSpecification,
    dispose() {
      listeners.delete(listen)
      map.remove()
    }
  }
}
