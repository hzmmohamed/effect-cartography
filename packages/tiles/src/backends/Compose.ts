/**
 * Combinators that work on any backend, so a tile pipeline reads as one line:
 *
 * ```ts
 * const tiles = pmtiles.pipe(withRetry(), withFallback(live), withDedup, withCache)
 * ```
 *
 * Each returns a backend with the same encoding; tiers and requirements are
 * tracked in the type (`withFallback` unions the tiers, `withCache` adds a
 * `TileCache` requirement).
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Schedule from "effect/Schedule"
import type { Tier, TileRequest } from "../TileService.ts"
import { BackendError, type BackendFailure, build, type Encoding, type Served, supports, type TileBackend } from "./Backend.ts"
import { TileCache } from "./TileCache.ts"

/**
 * The cache key of a request: the backend's content version and the request,
 * nothing else. Theme, app state and feature-state are not in a `TileRequest`,
 * so they can't reach the key: a theme switch or a route filter reuses every
 * cached tile.
 */
export const cacheKey = (version: string, r: TileRequest): string =>
  `${version}/${encodeURIComponent(r.dataset)}/${encodeURIComponent(r.source)}/${r.tier}/${r.z}/${r.x}/${r.y}`

/**
 * Read through a `TileCache` (provided as a Layer: `TileCache.memory()` in Node,
 * `TileCache.cacheStorage()` in a browser). A hit reports the backend that made
 * the tile originally.
 */
export const withCache = <T extends Tier, Enc extends Encoding, R>(self: TileBackend<T, Enc, R>): TileBackend<T, Enc, R | TileCache> =>
  build({
    name: self.name,
    storage: self.storage,
    encoding: self.encoding,
    tiers: self.tiers,
    version: self.version,
    getTile: (request) =>
      Effect.gen(function*() {
        const cache = yield* TileCache
        const key = cacheKey(self.version, request)
        const t0 = performance.now()
        const hit = yield* cache.get(key)
        if (hit) {
          return {
            bytes: hit.bytes,
            layers: hit.layers,
            ms: performance.now() - t0,
            via: { servedBy: hit.servedBy, cache: "hit", fellBack: [], attempts: 0, shared: false }
          } satisfies Served
        }
        const tile = yield* self.getTile(request)
        yield* cache.set(key, { bytes: tile.bytes, layers: tile.layers, servedBy: tile.via.servedBy })
        return { ...tile, via: { ...tile.via, cache: "miss" } } satisfies Served
      })
  })

export interface RetryOptions {
  /** Retries after the first attempt. Default 2. */
  readonly times?: number
  /** First delay; doubles each retry, with jitter. Default 50 ms. */
  readonly base?: number
}

/**
 * Retry failures the backend marked retryable (network, 5xx, outage), with
 * exponential backoff. `TierUnsupported` and final errors pass straight through.
 */
export const withRetry = (options: RetryOptions = {}) =>
<T extends Tier, Enc extends Encoding, R>(self: TileBackend<T, Enc, R>): TileBackend<T, Enc, R> =>
  build({
    name: self.name,
    storage: self.storage,
    encoding: self.encoding,
    tiers: self.tiers,
    version: self.version,
    getTile: (request) =>
      Effect.suspend(() => {
        let attempts = 0
        return Effect.suspend(() => (attempts++, self.getTile(request))).pipe(
          Effect.retry({
            schedule: Schedule.exponential(`${options.base ?? 50} millis`).pipe(Schedule.jittered),
            times: options.times ?? 2,
            while: (e: BackendFailure) => e._tag === "BackendError" && e.retryable
          }),
          Effect.map((tile): Served => ({ ...tile, via: { ...tile.via, attempts: tile.via.attempts + attempts - 1 } })),
          Effect.mapError((e): BackendFailure =>
            e._tag === "BackendError" && attempts > 1 ? new BackendError({ ...e, reason: `${e.reason} (${attempts} attempts)` }) : e
          )
        )
      })
  })

/**
 * Try `self`, and on any failure (or a tier `self` doesn't make) try `next`.
 * The result makes the tiers of both. The cache version joins both versions,
 * so a cache in front of a fallback changes keys when either side does.
 *
 * Both must have the same encoding: falling back from PNG to MVT is a type error.
 */
export const withFallback = <T2 extends Tier, Enc extends Encoding, R2>(next: TileBackend<T2, Enc, R2>) =>
<T1 extends Tier, R1>(self: TileBackend<T1, Enc, R1>): TileBackend<T1 | T2, Enc, R1 | R2> =>
  build({
    name: `${self.name} → ${next.name}`,
    storage: "composite",
    encoding: self.encoding,
    tiers: [...new Set<T1 | T2>([...self.tiers, ...next.tiers])],
    version: `${self.version}+${next.version}`,
    getTile: (request) => {
      const viaNext = (why: string) =>
        Effect.map(next.getTile(request), (tile): Served => ({ ...tile, via: { ...tile.via, fellBack: [why, ...tile.via.fellBack] } }))
      if (!supports(self, request.tier)) return viaNext(`${self.name}: no ${request.tier} tiles`)
      return self.getTile(request).pipe(
        Effect.catch((e: BackendFailure) =>
          viaNext(e._tag === "BackendError" ? `${e.backend}: ${e.reason}` : `${e.backend}: no ${request.tier} tiles`)
        )
      )
    }
  })

/**
 * Share in-flight requests: a second request for a tile already being fetched
 * waits for the first instead of fetching it again. The shared work is
 * interrupted only when every caller waiting on it has been.
 */
export const withDedup = <T extends Tier, Enc extends Encoding, R>(self: TileBackend<T, Enc, R>): TileBackend<T, Enc, R> => {
  interface Flight {
    readonly done: Deferred.Deferred<Served, BackendFailure>
    waiters: number
    fiber?: Fiber.Fiber<void>
  }
  const inflight = new Map<string, Flight>()
  return build({
    name: self.name,
    storage: self.storage,
    encoding: self.encoding,
    tiers: self.tiers,
    version: self.version,
    getTile: (request) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          const key = cacheKey(self.version, request)
          let flight = inflight.get(key)
          const shared = flight !== undefined
          if (!flight) {
            const f: Flight = { done: yield* Deferred.make<Served, BackendFailure>(), waiters: 0 }
            inflight.set(key, flight = f)
            f.fiber = yield* self.getTile(request).pipe(
              Effect.exit,
              Effect.flatMap((exit) => {
                if (inflight.get(key) === f) inflight.delete(key)
                return Deferred.done(f.done, exit)
              }),
              Effect.asVoid,
              Effect.forkDetach
            )
          }
          const f = flight
          f.waiters++
          const tile = yield* restore(Deferred.await(f.done)).pipe(
            Effect.onInterrupt(() =>
              Effect.suspend(() => {
                if (--f.waiters > 0 || !f.fiber) return Effect.void
                if (inflight.get(key) === f) inflight.delete(key)
                return Fiber.interrupt(f.fiber)
              })
            )
          )
          return shared ? { ...tile, via: { ...tile.via, shared: true } } : tile
        })
      )
  })
}

/**
 * Make a backend fail (retryably, like a network outage) while `down()` is true.
 * The demo's "simulate a failure" switch; tests use it for fallback and retry.
 */
export const withOutage = (down: (request: TileRequest) => boolean) =>
<T extends Tier, Enc extends Encoding, R>(self: TileBackend<T, Enc, R>): TileBackend<T, Enc, R> =>
  build({
    name: self.name,
    storage: self.storage,
    encoding: self.encoding,
    tiers: self.tiers,
    version: self.version,
    getTile: (request) =>
      down(request)
        ? Effect.fail(new BackendError({ backend: self.name, request, reason: "simulated outage", retryable: true }))
        : self.getTile(request)
  })

export interface Event {
  readonly request: TileRequest
  readonly ms: number
  readonly outcome: Exit.Exit<Served, BackendFailure>
}

/** Report every request's outcome (served, failed or interrupted) and timing. */
export const observe = (onEvent: (event: Event) => void) =>
<T extends Tier, Enc extends Encoding, R>(self: TileBackend<T, Enc, R>): TileBackend<T, Enc, R> =>
  build({
    name: self.name,
    storage: self.storage,
    encoding: self.encoding,
    tiers: self.tiers,
    version: self.version,
    getTile: (request) =>
      Effect.suspend(() => {
        const t0 = performance.now()
        return self.getTile(request).pipe(
          Effect.onExit((outcome) => Effect.sync(() => onEvent({ request, ms: performance.now() - t0, outcome })))
        )
      })
  })
