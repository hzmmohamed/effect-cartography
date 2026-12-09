/**
 * "What feature is under the pointer?" as one service with interchangeable
 * implementations, like `TileService` for tiles:
 *
 * | Layer                  | where the work runs                         | what leaves the device   |
 * |------------------------|---------------------------------------------|--------------------------|
 * | `Maplibre.layer`       | `queryRenderedFeatures`, main thread         | nothing                  |
 * | `Worker.layer`         | pick tiles, looked up in a Web Worker        | nothing, or tile requests|
 * | `Server.layer`         | a spatial index on a server                  | every pointer position   |
 *
 * Every implementation honours state: a feature hidden by a `visibleWhen`
 * that reads state (it stays in the tiles, only its opacity is 0) is never
 * picked; the one beneath it is.
 */
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import type * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"

export interface Query {
  /** The pointer, as a map coordinate. */
  readonly point: { readonly lng: number; readonly lat: number }
  /** The map's zoom when the pointer moved. */
  readonly zoom: number
  /** The pointer in the map's canvas, if known (`Maplibre.layer` uses it instead of projecting `point`). */
  readonly pixel?: { readonly x: number; readonly y: number } | undefined
  /** Layer ids to consider. Default: every layer the implementation picks from. */
  readonly layers?: ReadonlyArray<string> | undefined
}

export interface Picked {
  readonly layer: string
  /** The source id (for vector tiles, the tile layer). */
  readonly source: string
  readonly id: string | number
  /**
   * The feature's properties as the implementation knows them: all of them
   * from MapLibre or the server, only the id and the fields visibility reads
   * from a pick tile.
   */
  readonly properties: Readonly<Record<string, unknown>>
}

export class PickError extends Data.TaggedError("PickError")<{ readonly reason: string }> {}

/** What leaves the device while picking. */
export type Egress = "nothing" | "tile requests only" | "every pointer position"

export interface Viewport {
  readonly bounds: { readonly west: number; readonly south: number; readonly east: number; readonly north: number }
  readonly zoom: number
}

export class PickService extends Context.Service<PickService, {
  readonly pick: (query: Query) => Effect.Effect<Option.Option<Picked>, PickError>
  /**
   * App state that `visibleWhen` reads changed. Implementations that evaluate
   * visibility away from the map (a worker, a server) keep a copy; the
   * MapLibre one reads it from `Runtime.Live`.
   */
  readonly setState: (name: string, value: unknown) => void
  /** The camera settled: implementations that need tiles can fetch the viewport's now. */
  readonly viewport: (viewport: Viewport) => void
  readonly egress: Egress
}>()("stagemap/PickService") {}

export const pick = (query: Query): Effect.Effect<Option.Option<Picked>, PickError, PickService> =>
  Effect.gen(function*() {
    const service = yield* PickService
    return yield* service.pick(query)
  })

export const same = (a: Option.Option<Picked>, b: Option.Option<Picked>): boolean =>
  Option.isNone(a) ? Option.isNone(b) : Option.isSome(b) && a.value.layer === b.value.layer && a.value.id === b.value.id

// ── hover ────────────────────────────────────────────────────────────────────

export interface Hover {
  /** The pointer moved: pick under it. A pick still in flight is interrupted (only the latest matters). */
  move(query: Query): void
  /** The pointer left the map. */
  leave(): void
  readonly current: Option.Option<Picked>
  /** Picks interrupted by a newer move before they answered. */
  readonly superseded: number
}

export interface HoverOptions {
  /** The hovered feature changed (from `previous` to `next`). Set the highlight here. */
  readonly onChange: (next: Option.Option<Picked>, previous: Option.Option<Picked>) => void
  /** Every pick that completed, with the query that started it (for latency readouts). */
  readonly onSettled?: (result: Option.Option<Picked>, query: Query) => void
  readonly onError?: (error: PickError) => void
}

/**
 * Hover on top of any implementation: latest move wins, and `onChange` runs
 * only when the feature under the pointer changes. The synchronous part of
 * `move` is whatever the implementation does before its first async step: a
 * `queryRenderedFeatures` for MapLibre, a `postMessage` for the worker.
 */
export const hover = (options: HoverOptions): Effect.Effect<Hover, never, PickService> =>
  Effect.gen(function*() {
    const service = yield* PickService
    let current: Option.Option<Picked> = Option.none()
    let inflight: Fiber.Fiber<unknown, unknown> | undefined
    let superseded = 0
    let generation = 0

    const settle = (next: Option.Option<Picked>) => {
      if (same(next, current)) return
      const previous = current
      current = next
      options.onChange(next, previous)
    }

    const stop = (count: boolean) => {
      if (inflight) {
        if (count) superseded++
        inflight.interruptUnsafe()
        inflight = undefined
      }
    }

    return {
      move(query) {
        stop(true)
        const mine = ++generation
        const fiber = Effect.runFork(service.pick(query).pipe(
          Effect.tap((r) =>
            Effect.sync(() => {
              if (mine !== generation) return
              inflight = undefined
              options.onSettled?.(r, query)
              settle(r)
            })
          ),
          Effect.catch((e: PickError) => Effect.sync(() => options.onError?.(e)))
        ))
        // a synchronous implementation has finished already
        if (mine === generation && fiber.pollUnsafe() === undefined) inflight = fiber
      },
      leave() {
        generation++
        stop(false)
        settle(Option.none())
      },
      get current() {
        return current
      },
      get superseded() {
        return superseded
      }
    }
  })
