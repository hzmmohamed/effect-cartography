// Hover on a tiled map through one PickService, with the implementation chosen per map.
// The map itself is the Split page's: pre-styled tiles made in a Web Worker.
import { Lookup, Maplibre, PickService, Server, Worker as PickWorker } from "@stagemap/pick"
import { Runtime } from "@stagemap/style"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Option from "effect/Option"
import * as maplibregl from "maplibre-gl"
import { routes, selectedRoute, StopStatus, stops } from "../examples/staged/model.ts"
import { compileFor, warm } from "../split/controller.ts"
import { clusters } from "../split/style.ts"
import { pickLayers, tier, type WorkerInit } from "./spec.ts"

export type Impl = "maplibre" | "tiles-local" | "tiles-http" | "server"

export const impls: ReadonlyArray<readonly [Impl, string]> = ([
  ["maplibre", "MapLibre queryRenderedFeatures (main thread)"],
  ["tiles-local", "Pick tiles made in a worker, looked up there"],
  ["tiles-http", "Pick tiles made by the server, looked up in a worker"],
  ["server", "Server index: every pointer position over HTTP"]
] as const).filter(([i]) => (import.meta as { env?: { DEV?: boolean } }).env?.DEV !== false || (i !== "tiles-http" && i !== "server")) // a static build has no pick server

const spawn = () => new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })

const layerFor = (impl: Impl, map: maplibregl.Map, live: Runtime.Live, dataset: string, onTile: (e: Lookup.TileEvent) => void): Layer.Layer<PickService.PickService> => {
  switch (impl) {
    case "maplibre":
      return Maplibre.layer(map as unknown as Maplibre.MapLike, live, { layers: pickLayers })
    case "tiles-local":
      return PickWorker.layer(spawn, { init: { dataset, source: "local" } satisfies WorkerInit, egress: "nothing", onTile })
    case "tiles-http":
      return PickWorker.layer(spawn, { init: { dataset, source: "http" } satisfies WorkerInit, egress: "tile requests only", onTile })
    case "server":
      return Server.layer("/pick", { dataset, tier })
  }
}

/** Status lives on the client: the hover highlight is feature-state, set through `Runtime.setStatus`. */
const sources = { stops, routes, "stop-clusters": clusters.source } as const

export interface Readings {
  /** Main thread, synchronous, per pointer move: the handler and anything it ran before returning. */
  readonly handlerMs: Array<number>
  /** Main thread, when an asynchronous answer arrives: the highlight change. */
  readonly replyMs: Array<number>
  /** Pointer event → highlight set (or confirmed unchanged), per completed pick. */
  readonly latencyMs: Array<number>
  readonly tiles: Array<Lookup.TileEvent>
  moves: number
}

export interface PickMap {
  readonly map: maplibregl.Map
  readonly live: Runtime.Live
  readonly impl: Impl
  readonly service: PickService.PickService["Service"]
  readonly hover: PickService.Hover
  readonly readings: Readings
  /** Called with the hovered feature whenever it changes. */
  onHover?: (picked: Option.Option<PickService.Picked>) => void
  reset(): void
  selectRoute(route: string | null): void
  dispose(): void
}

export const createPickMap = async (
  container: HTMLElement,
  init: { center: [number, number]; zoom: number; fadeDuration?: number },
  options: { readonly impl: Impl; readonly dataset: number }
): Promise<PickMap> => {
  await warm("worker", options.dataset, tier)
  const compiled = compileFor({ placement: "worker", tier, dataset: options.dataset, theme: "light" })
  const map = new maplibregl.Map({ container, style: compiled.spec as maplibregl.StyleSpecification, ...init })
  const live = Runtime.attach(map, compiled)
  const readings: Readings = { handlerMs: [], replyMs: [], latencyMs: [], tiles: [], moves: 0 }
  const rt = ManagedRuntime.make(layerFor(options.impl, map, live, String(options.dataset), (e) => readings.tiles.push(e)))
  const service = rt.runSync(Effect.gen(function*() {
    return yield* PickService.PickService
  }))

  const started = new WeakMap<PickService.Query, number>()
  let inHandler = false
  const self: PickMap = {
    map,
    live,
    impl: options.impl,
    service,
    readings,
    hover: rt.runSync(PickService.hover({
      onSettled: (_, query) => {
        const t0 = started.get(query)
        if (t0 !== undefined) readings.latencyMs.push(performance.now() - t0)
      },
      onChange: (next, previous) => {
        const t0 = performance.now()
        if (Option.isSome(previous)) live.setStatus(sources[previous.value.source as keyof typeof sources], previous.value.id, StopStatus.Idle)
        if (Option.isSome(next)) live.setStatus(sources[next.value.source as keyof typeof sources], next.value.id, StopStatus.Hovered)
        self.onHover?.(next)
        if (!inHandler) readings.replyMs.push(performance.now() - t0)
      },
      onError: (e) => console.error("pick failed:", e.reason)
    })),
    reset() {
      readings.handlerMs.length = readings.replyMs.length = readings.latencyMs.length = readings.tiles.length = 0
      readings.moves = 0
    },
    selectRoute(route) {
      live.setState(selectedRoute, route)
      service.setState(selectedRoute.name, route)
    },
    dispose() {
      void rt.dispose()
      map.remove()
    }
  }

  map.on("mousemove", (e) => {
    const t0 = performance.now()
    inHandler = true
    const query: PickService.Query = { point: e.lngLat, zoom: map.getZoom(), pixel: e.point }
    // the event's own timestamp, so the latency includes MapLibre's event dispatch
    started.set(query, e.originalEvent.timeStamp)
    self.hover.move(query)
    inHandler = false
    readings.handlerMs.push(performance.now() - t0)
    readings.moves++
  })
  map.getCanvas().addEventListener("mouseleave", () => self.hover.leave())
  // let tile-based implementations fetch the pick tiles for where the camera settled
  map.on("idle", () => {
    const b = map.getBounds()
    service.viewport({ bounds: { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() }, zoom: map.getZoom() })
  })
  return self
}
