/**
 * Pick tiles looked up in a Web Worker. The page posts the pointer and gets
 * back an id; the pick tiles, their decoding and the visibility checks all
 * live in the worker, so a pointer move costs the main thread one
 * `postMessage`.
 *
 * Interruption is a message, as in `@stagemap/tiles`' worker: when the hover
 * helper interrupts a pick (the pointer moved again), the page posts `Cancel`;
 * the worker drops the pick, and aborts the pick tile it was waiting for if
 * nothing else wants it.
 */
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Lookup from "./Lookup.ts"
import { type Egress, PickError, PickService, type Picked, type Query, type Viewport } from "./PickService.ts"

export type ToWorker =
  | { readonly _tag: "Init"; readonly options: unknown }
  | { readonly _tag: "Pick"; readonly id: number; readonly query: Query }
  | { readonly _tag: "Cancel"; readonly id: number }
  | { readonly _tag: "State"; readonly name: string; readonly value: unknown }
  | { readonly _tag: "Viewport"; readonly viewport: Viewport }

export type FromWorker =
  | { readonly _tag: "Picked"; readonly id: number; readonly picked: Picked | null }
  | { readonly _tag: "Failed"; readonly id: number; readonly reason: string }
  | { readonly _tag: "Tile"; readonly event: Lookup.TileEvent }

/** The parts of `Worker`, `MessagePort` and a worker's `self` this module uses. */
export interface Port {
  postMessage(message: unknown): void
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void
  start?(): void
}

/**
 * Worker side: answer picks on `port` (`self` inside a worker). `configure`
 * turns the page's `Init` options into the engine's: the spec (built from the
 * same style module the page imports), the dataset, and how to load tiles.
 */
export const serve = (port: Port, configure: (options: unknown) => Omit<Lookup.Options, "onTile">): { engine(): Lookup.Engine | undefined } => {
  let engine: Lookup.Engine | undefined
  const running = new Map<number, AbortController>()
  const post = (m: FromWorker) => port.postMessage(m)
  port.addEventListener("message", (event) => {
    const m = event.data as ToWorker
    switch (m._tag) {
      case "Init":
        engine = Lookup.make({ ...configure(m.options), onTile: (e) => post({ _tag: "Tile", event: e }) })
        return
      case "State":
        return engine?.setState(m.name, m.value)
      case "Viewport":
        return engine?.viewport(m.viewport)
      case "Cancel":
        running.get(m.id)?.abort()
        running.delete(m.id)
        return
      case "Pick": {
        if (!engine) return post({ _tag: "Failed", id: m.id, reason: "pick worker not initialised" })
        const controller = new AbortController()
        running.set(m.id, controller)
        engine.pick(m.query, controller.signal).then(
          (picked) => {
            running.delete(m.id)
            post({ _tag: "Picked", id: m.id, picked: picked ?? null })
          },
          (e) => {
            running.delete(m.id)
            if (!(e instanceof Lookup.Aborted)) post({ _tag: "Failed", id: m.id, reason: e instanceof Error ? e.message : String(e) })
          }
        )
      }
    }
  })
  port.start?.()
  return { engine: () => engine }
}

export interface LayerOptions {
  /** Sent to the worker's `configure`. Plain data. */
  readonly init: unknown
  /** What the worker's loader sends over the network: `"nothing"` when it makes tiles itself. */
  readonly egress: Egress
  readonly onTile?: (event: Lookup.TileEvent) => void
}

/** Page side: a `PickService` backed by the worker `spawn` creates; terminated when the layer's scope closes. */
export const layer = (spawn: () => Port & { terminate(): void }, options: LayerOptions): Layer.Layer<PickService> =>
  Layer.effect(PickService)(Effect.gen(function*() {
    const worker = yield* Effect.acquireRelease(Effect.sync(spawn), (w) => Effect.sync(() => w.terminate()))
    const pending = new Map<number, (e: Effect.Effect<Option.Option<Picked>, PickError>) => void>()
    let next = 0
    const post = (m: ToWorker) => worker.postMessage(m)
    worker.addEventListener("message", (event) => {
      const m = event.data as FromWorker
      if (m._tag === "Tile") return options.onTile?.(m.event)
      const resume = pending.get(m.id)
      if (!resume) return
      pending.delete(m.id)
      resume(m._tag === "Picked" ? Effect.succeed(Option.fromNullishOr(m.picked)) : Effect.fail(new PickError({ reason: m.reason })))
    })
    worker.start?.()
    post({ _tag: "Init", options: options.init })
    return {
      egress: options.egress,
      pick: (query: Query) =>
        Effect.callback<Option.Option<Picked>, PickError>((resume) => {
          const id = next++
          pending.set(id, resume)
          post({ _tag: "Pick", id, query: { point: query.point, zoom: query.zoom, layers: query.layers } })
          // runs when the fiber is interrupted while waiting
          return Effect.sync(() => {
            if (pending.delete(id)) post({ _tag: "Cancel", id })
          })
        }),
      setState: (name: string, value: unknown) => post({ _tag: "State", name, value }),
      viewport: (viewport: Viewport) => post({ _tag: "Viewport", viewport })
    }
  }))
