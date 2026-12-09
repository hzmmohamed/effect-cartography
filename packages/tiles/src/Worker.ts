/**
 * The worker placement. The page side is a `TileService` Layer that posts
 * requests to a Web Worker; the worker side (`serve`) cuts tiles from the same
 * `Tiler` the other placements use.
 *
 * Interruption is a message: when MapLibre drops a tile (it scrolled away), the
 * Effect is interrupted and posts `Cancel`. Cutting a tile is synchronous, so a
 * cancel can't stop one in progress, but the worker cuts one tile per task and
 * drops cancelled requests still in its queue, which is where a fast pan's
 * wasted work piles up.
 */
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { type Catalog, type Tile, TileError, type TileRequest, TileService } from "./TileService.ts"

export type ToWorker =
  | { readonly _tag: "Tile"; readonly id: number; readonly request: TileRequest }
  | { readonly _tag: "Cancel"; readonly id: number }

export type FromWorker =
  | { readonly _tag: "Done"; readonly id: number; readonly tile: Tile }
  | { readonly _tag: "Failed"; readonly id: number; readonly reason: string }

/** The parts of `Worker`, `MessagePort` and a worker's `self` this module uses. */
export interface Port {
  postMessage(message: unknown, transfer?: Array<Transferable>): void
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void
  start?(): void
}

export interface Stats {
  served: number
  /** Requests dropped from the queue because the page cancelled them first. */
  cancelled: number
}

/** Worker side: answer tile requests on `port` (`self` inside a worker). */
export const serve = (port: Port, catalog: Catalog): Stats => {
  const stats: Stats = { served: 0, cancelled: 0 }
  const queue: Array<{ id: number; request: TileRequest }> = []
  let scheduled = false
  // One tile per macrotask, so `Cancel` messages are seen between tiles.
  const tick = new MessageChannel()
  const schedule = () => {
    if (scheduled || queue.length === 0) return
    scheduled = true
    tick.port2.postMessage(null)
  }
  tick.port1.onmessage = () => {
    scheduled = false
    const job = queue.shift()
    if (job) {
      try {
        const tile = catalog(job.request.dataset).getTile(job.request)
        stats.served++
        port.postMessage({ _tag: "Done", id: job.id, tile } satisfies FromWorker, [tile.bytes.buffer as ArrayBuffer])
      } catch (e) {
        port.postMessage({ _tag: "Failed", id: job.id, reason: e instanceof Error ? e.message : String(e) } satisfies FromWorker)
      }
    }
    schedule()
  }
  port.addEventListener("message", (event) => {
    const m = event.data as ToWorker
    if (m._tag === "Tile") {
      queue.push({ id: m.id, request: m.request })
      schedule()
    } else {
      const i = queue.findIndex((j) => j.id === m.id)
      if (i >= 0) {
        queue.splice(i, 1)
        stats.cancelled++
      }
    }
  })
  port.start?.()
  return stats
}

/** Page side: a `TileService` backed by the worker `spawn` creates; terminated when the layer's scope closes. */
export const layer = (spawn: () => Port & { terminate(): void }): Layer.Layer<TileService> =>
  Layer.effect(TileService)(Effect.gen(function*() {
    const worker = yield* Effect.acquireRelease(Effect.sync(spawn), (w) => Effect.sync(() => w.terminate()))
    const pending = new Map<number, { request: TileRequest; resume: (e: Effect.Effect<Tile, TileError>) => void }>()
    let next = 0
    worker.addEventListener("message", (event) => {
      const m = event.data as FromWorker
      const p = pending.get(m.id)
      if (!p) return
      pending.delete(m.id)
      p.resume(m._tag === "Done" ? Effect.succeed(m.tile) : Effect.fail(new TileError({ request: p.request, reason: m.reason })))
    })
    worker.start?.()
    return {
      getTile: (request: TileRequest) =>
        Effect.callback<Tile, TileError>((resume) => {
          const id = next++
          pending.set(id, { request, resume })
          worker.postMessage({ _tag: "Tile", id, request } satisfies ToWorker)
          // runs when the fiber is interrupted while waiting
          return Effect.sync(() => {
            if (pending.delete(id)) worker.postMessage({ _tag: "Cancel", id } satisfies ToWorker)
          })
        })
    }
  }))
