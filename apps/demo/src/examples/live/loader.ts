// What arrives every 100 ms, and how it gets onto the map.
import { Runtime, Source, Validation } from "@stagemap/style"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { type Vehicle, vehicles, vehiclesV1 } from "./vehicles.ts"

// ── producer side (a server or a worker) ─────────────────────────────────────
// Typed rows, stamped with the hash of the Schema they were built against.
export const produce = (rows: ReadonlyArray<Runtime.Feature<Vehicle>>, build: "current" | "stale") =>
  build === "current"
    ? Source.envelope(vehicles, rows)
    : { schema: Source.schemaHash(vehiclesV1), features: rows } // an older deploy

// ── client side ──────────────────────────────────────────────────────────────
// The payload is `unknown` here: it came over the wire. One call site; the
// Validation level comes from the context, so dev and prod differ only in
// what is provided at the edge, e.g.
//   Effect.provide(Validation.layer(import.meta.env.DEV ? Validation.Full : Validation.HashMatch))
export const onMessage = (live: Runtime.Live, payload: unknown) => Runtime.load(live, vehicles, payload)

// The demo switches levels at runtime, so it provides the level per tick.
export const tick = (live: Runtime.Live, payload: unknown, level: Validation.Level) =>
  onMessage(live, payload).pipe(Effect.provideService(Validation.Validation, level), Effect.runSyncExit)

export type TickResult = Exit.Exit<Runtime.LoadReport, Validation.DataError>

// Rows built by our own typed code skip the check entirely; the type is the proof.
export const loadLocal = (live: Runtime.Live, rows: ReadonlyArray<Runtime.Feature<Vehicle>>) =>
  live.setDataUnchecked(vehicles, rows)
