/**
 * Session tapes: a map session as a sequence of input events on a frame clock,
 * which replays to the same map calls every time.
 *
 * PocketJS treats time as a frame counter and delivers every effect at a frame
 * boundary, so a session is a pure fold over its input and can be recorded,
 * replayed, forked and compared frame by frame (docs/pocketjs.md, toy 2). This
 * module applies the same rule to stagemap's `Runtime.Live`:
 *
 * - **Events** are what the runtime exposes: `setState`, `setStatus`, data loads
 *   (by reference and content hash, never inline), `restyle` (by reference and
 *   compiled-style hash), camera moves, and pointer events (kept for provenance).
 * - **Time is the frame counter.** An event that arrives mid-frame is queued and
 *   applied at the start of the next frame, in FIFO order. Recording and replay
 *   run the same `apply`, so a replay is the recording by construction.
 * - **A golden log** is the `Recorder`'s map calls per frame: "which MapLibre
 *   calls does this session make on that target" becomes a snapshot, and two
 *   logs compare with `firstDivergence`.
 *
 * ```ts
 * const lib = Tape.library({ statuses: [StopStatus], styles: { light: compiled } })
 * const session = Tape.record(live, { library: lib, start: "light" })
 * requestAnimationFrame(function loop() { session.tick(); requestAnimationFrame(loop) })
 * session.setState(selectedRoute, "R2")             // lands at the next frame start
 * const tape = session.tape()
 * Tape.encode(tape)                                  // compact JSON
 * Tape.golden(tape, lib)                             // [{ frame, input, ops }] on a fresh Recorder
 * Tape.firstDivergence(Tape.golden(tape, lib), Tape.golden(Tape.fork(tape, 90, [...]), lib)) // 90
 * ```
 */
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"
import type { Compiled } from "./Compile.ts"
import { fnv64 } from "./internal/hash.ts"
import * as Recorder from "./Recorder.ts"
import * as Runtime from "./Runtime.ts"
import type { AnySource, PropertiesOf } from "./Source.ts"
import type { StateKey } from "./State.ts"
import { type Constructors, nameOf, type Status, type Value as StatusValue } from "./Status.ts"
import * as Validation from "./Validation.ts"

// ── the value ────────────────────────────────────────────────────────────────

export interface Camera {
  readonly lng: number
  readonly lat: number
  readonly zoom: number
}

/** One input. Every field is plain JSON; references point into a `Library`. */
export const Event = Schema.Union([
  /** `value` is the key's Schema-encoded value. */
  Schema.TaggedStruct("SetState", { key: Schema.String, value: Schema.Json }),
  Schema.TaggedStruct("SetStatus", {
    source: Schema.String,
    id: Schema.Union([Schema.String, Schema.Number]),
    status: Schema.String,
    tag: Schema.String
  }),
  /** Data by reference: `ref` names it in the library, `hash` pins its content. */
  Schema.TaggedStruct("Load", { source: Schema.String, ref: Schema.String, hash: Schema.String, features: Schema.Int }),
  /** A compiled style by reference; `hash` pins it on the target it was recorded on. */
  Schema.TaggedStruct("Restyle", { ref: Schema.String, hash: Schema.String, target: Schema.String }),
  Schema.TaggedStruct("Camera", { lng: Schema.Finite, lat: Schema.Finite, zoom: Schema.Finite }),
  /** Provenance only: a replay never acts on it (the effects it caused are their own events). */
  Schema.TaggedStruct("Pointer", {
    kind: Schema.Literals(["move", "down", "up", "leave"]),
    x: Schema.Finite,
    y: Schema.Finite
  })
])
export type Event = typeof Event.Type

export interface Entry {
  /** The frame at whose start the event applies. */
  readonly frame: number
  readonly event: Event
}

export interface Tape {
  /** Frames per second the frame counter stood for when recorded (display only: replay has no clock). */
  readonly hz: number
  /** Length in frames. Frames after the last event are idle. */
  readonly frames: number
  /** Library reference of the compiled style the session started from. */
  readonly start: string
  /** Sorted by frame; within a frame, in the order they arrived. */
  readonly events: ReadonlyArray<Entry>
}

/**
 * The wire form: one tuple per event, `[frame, kind, ...fields]`. The demo's
 * 30-second session is about a kilobyte; a long idle stretch costs nothing.
 */
const F = Schema.Int
const WireEvent = Schema.Union([
  Schema.Tuple([F, Schema.Literal("state"), Schema.String, Schema.Json]),
  Schema.Tuple([F, Schema.Literal("status"), Schema.String, Schema.Union([Schema.String, Schema.Number]), Schema.String, Schema.String]),
  Schema.Tuple([F, Schema.Literal("load"), Schema.String, Schema.String, Schema.String, Schema.Int]),
  Schema.Tuple([F, Schema.Literal("restyle"), Schema.String, Schema.String, Schema.String]),
  Schema.Tuple([F, Schema.Literal("camera"), Schema.Finite, Schema.Finite, Schema.Finite]),
  Schema.Tuple([F, Schema.Literal("pointer"), Schema.Literals(["move", "down", "up", "leave"]), Schema.Finite, Schema.Finite])
])
type WireEvent = typeof WireEvent.Type

const Wire = Schema.Struct({
  tape: Schema.Literal(1),
  hz: Schema.Finite,
  frames: Schema.Int,
  start: Schema.String,
  events: Schema.Array(WireEvent)
})

const Decoded = Schema.Struct({
  hz: Schema.Finite,
  frames: Schema.Int,
  start: Schema.String,
  events: Schema.Array(Schema.Struct({ frame: Schema.Int, event: Event }))
})

const toWire = ({ frame: f, event: e }: Entry): WireEvent => {
  switch (e._tag) {
    case "SetState":
      return [f, "state", e.key, e.value]
    case "SetStatus":
      return [f, "status", e.source, e.id, e.status, e.tag]
    case "Load":
      return [f, "load", e.source, e.ref, e.hash, e.features]
    case "Restyle":
      return [f, "restyle", e.ref, e.hash, e.target]
    case "Camera":
      return [f, "camera", e.lng, e.lat, e.zoom]
    case "Pointer":
      return [f, "pointer", e.kind, e.x, e.y]
  }
}

const fromWire = (w: WireEvent): Entry => {
  const frame = w[0]
  switch (w[1]) {
    case "state":
      return { frame, event: { _tag: "SetState", key: w[2], value: w[3] } }
    case "status":
      return { frame, event: { _tag: "SetStatus", source: w[2], id: w[3], status: w[4], tag: w[5] } }
    case "load":
      return { frame, event: { _tag: "Load", source: w[2], ref: w[3], hash: w[4], features: w[5] } }
    case "restyle":
      return { frame, event: { _tag: "Restyle", ref: w[2], hash: w[3], target: w[4] } }
    case "camera":
      return { frame, event: { _tag: "Camera", lng: w[2], lat: w[3], zoom: w[4] } }
    case "pointer":
      return { frame, event: { _tag: "Pointer", kind: w[2], x: w[3], y: w[4] } }
  }
}

/** Wire ⇄ `Tape`. Decoding checks every tuple and that frames never go backwards. */
export const TapeSchema = Wire.pipe(
  Schema.decodeTo(
    Decoded,
    SchemaTransformation.transform<typeof Decoded.Encoded, typeof Wire.Type>({
      decode: (w) => ({ hz: w.hz, frames: w.frames, start: w.start, events: w.events.map(fromWire) }),
      encode: (t) => ({ tape: 1 as const, hz: t.hz, frames: t.frames, start: t.start, events: t.events.map(toWire) })
    })
  )
)

export class TapeError extends Data.TaggedError("TapeError")<{
  /** The frame being applied, or -1 for the tape as a whole. */
  readonly frame: number
  readonly message: string
}> {}

const ordered = (t: Tape): Tape => {
  for (let i = 0; i < t.events.length; i++) {
    const f = t.events[i]!.frame
    if (f < 0 || f >= t.frames) throw new TapeError({ frame: f, message: `event outside the tape's ${t.frames} frames` })
    if (i > 0 && f < t.events[i - 1]!.frame) throw new TapeError({ frame: f, message: "events must be sorted by frame" })
  }
  return t
}

/** Compact JSON. */
export const encode = (tape: Tape): string => JSON.stringify(Schema.encodeSync(TapeSchema)(ordered(tape)))

/** From JSON text or an already-parsed value. Throws a `SchemaError` or `TapeError` when it isn't a tape. */
export const decode = (input: unknown): Tape =>
  ordered(Schema.decodeUnknownSync(TapeSchema)(typeof input === "string" ? JSON.parse(input) : input))

// ── content hashes ───────────────────────────────────────────────────────────

const dataHashes = new WeakMap<object, string>()

/** Hash of the features as given (geometry and properties), cached per array. */
export const hashData = (features: ReadonlyArray<unknown>): string => {
  let h = dataHashes.get(features)
  if (h === undefined) dataHashes.set(features, h = fnv64(JSON.stringify(features)))
  return h
}

/** Hash of a compiled style's JSON: what the map is given. */
export const hashStyle = (compiled: Compiled): string => fnv64(JSON.stringify(compiled.spec))

// ── where references resolve ─────────────────────────────────────────────────

/**
 * What a tape's references point at. A recording session fills it as it goes;
 * a replay elsewhere (a test, a CI job) builds one with the same names. Styles
 * are per target: a tape recorded on the web replays on native when `styles`
 * answers each ref with that target's compile.
 */
export interface Library {
  data(ref: string): ReadonlyArray<Runtime.Feature<unknown>> | undefined
  style(ref: string): Compiled | undefined
  state(name: string): StateKey<string, unknown> | undefined
  status(name: string): (Status<string> & Constructors<string>) | undefined
  addData(ref: string, features: ReadonlyArray<Runtime.Feature<unknown>>): void
  addStyle(ref: string, compiled: Compiled): void
  addState(key: StateKey<string, any>): void
  addStatus(status: Status<string> & Constructors<string>): void
}

export interface LibraryInit {
  readonly data?: Readonly<Record<string, ReadonlyArray<Runtime.Feature<unknown>>>>
  /** A ref → compiled map, or a function (e.g. compile on demand for one target). */
  readonly styles?: Readonly<Record<string, Compiled>> | ((ref: string) => Compiled | undefined)
  readonly states?: ReadonlyArray<StateKey<string, any>>
  readonly statuses?: ReadonlyArray<Status<string> & Constructors<string>>
}

export const library = (init: LibraryInit = {}): Library => {
  const data = new Map(Object.entries(init.data ?? {}))
  const styles = new Map(typeof init.styles === "function" ? [] : Object.entries(init.styles ?? {}))
  const lookup = typeof init.styles === "function" ? init.styles : undefined
  const states = new Map((init.states ?? []).map((k) => [k.name, k as StateKey<string, unknown>]))
  const statuses = new Map((init.statuses ?? []).map((s) => [s.name, s]))
  return {
    data: (ref) => data.get(ref),
    style: (ref) => {
      let c = styles.get(ref)
      if (!c && lookup) {
        c = lookup(ref)
        if (c) styles.set(ref, c)
      }
      return c
    },
    state: (name) => states.get(name),
    status: (name) => statuses.get(name),
    addData: (ref, features) => void data.set(ref, features),
    addStyle: (ref, compiled) => void styles.set(ref, compiled),
    addState: (key) => void states.set(key.name, key as StateKey<string, unknown>),
    addStatus: (status) => void statuses.set(status.name, status)
  }
}

// ── applying events (shared by recording and replay) ─────────────────────────

/** What events are applied to. `camera` and `pointer` are optional sinks. */
export interface Target {
  readonly live: Runtime.Live
  readonly library: Library
  readonly camera?: (camera: Camera) => void
  readonly pointer?: (pointer: Extract<Event, { _tag: "Pointer" }>) => void
}

const sourceOf = (live: Runtime.Live, id: string, frame: number): AnySource => {
  const s = live.compiled.sources.get(id)?.source
  if (!s) throw new TapeError({ frame, message: `source "${id}" is not in the compiled style` })
  return s
}

/** Apply one event now. Recording and every replay go through here. */
export const apply = (target: Target, { frame, event: e }: Entry): void => {
  const { live, library: lib } = target
  switch (e._tag) {
    case "SetState": {
      const key = lib.state(e.key) ?? live.compiled.states.get(e.key)
      if (!key) throw new TapeError({ frame, message: `state key "${e.key}" is unknown here` })
      live.setState(key, Schema.decodeUnknownSync(key.schema as Schema.Codec<unknown, unknown>)(e.value))
      return
    }
    case "SetStatus": {
      const status = lib.status(e.status)
      const value = status && (status as unknown as Record<string, StatusValue<string> | undefined>)[e.tag]
      if (!value || !status.tags.includes(e.tag)) {
        throw new TapeError({ frame, message: `status ${e.status}.${e.tag} is not in the library` })
      }
      live.setStatus(sourceOf(live, e.source, frame), e.id, value)
      return
    }
    case "Load": {
      const features = lib.data(e.ref)
      if (!features) throw new TapeError({ frame, message: `no data "${e.ref}" in the library` })
      const hash = hashData(features)
      if (hash !== e.hash) throw new TapeError({ frame, message: `data "${e.ref}" has hash ${hash}, the tape recorded ${e.hash}` })
      live.setDataUnchecked(sourceOf(live, e.source, frame), features as ReadonlyArray<Runtime.Feature<any>>)
      return
    }
    case "Restyle": {
      const compiled = lib.style(e.ref)
      if (!compiled) throw new TapeError({ frame, message: `no style "${e.ref}" in the library` })
      if (compiled.target.name === e.target && hashStyle(compiled) !== e.hash) {
        throw new TapeError({ frame, message: `style "${e.ref}" changed since the tape was recorded on ${e.target}` })
      }
      live.restyle(compiled)
      return
    }
    case "Camera":
      target.camera?.(e)
      return
    case "Pointer":
      target.pointer?.(e)
      return
  }
}

/** One line per event, for logs: `setState(selectedRoute) ← "R2"`. */
export const formatEvent = (e: Event): string => {
  switch (e._tag) {
    case "SetState":
      return `setState(${e.key}) ← ${JSON.stringify(e.value)}`
    case "SetStatus":
      return `setStatus(${e.source}/${e.id}) ← ${e.status}.${e.tag}`
    case "Load":
      return `load(${e.source}) ← ${e.ref} (${e.features} features, ${e.hash})`
    case "Restyle":
      return `restyle ← ${e.ref} (${e.hash} on ${e.target})`
    case "Camera":
      return `camera ← ${e.lng.toFixed(5)}, ${e.lat.toFixed(5)} @ z${e.zoom.toFixed(2)}`
    case "Pointer":
      return `pointer ${e.kind} ${e.x.toFixed(0)},${e.y.toFixed(0)}`
  }
}

// ── recording ────────────────────────────────────────────────────────────────

export interface Applied {
  /** The frame that just started. */
  readonly frame: number
  readonly events: ReadonlyArray<Event>
}

/**
 * A live session that records. It has `Live`'s mutators, but none of them
 * touch the map: each queues an event, and `tick()` starts the next frame by
 * applying the queue in order. Drive `tick` from `requestAnimationFrame` in a
 * page, or call it directly in a test.
 */
export interface Session {
  /** Frames started so far; the next event lands on frame `frames`. */
  readonly frames: number
  readonly library: Library
  setState<A>(key: StateKey<string, A>, value: A): void
  setStatus<Src extends AnySource>(source: Src, id: string | number, status: StatusValue<string>): void
  /** `ref` names the data in the library; default `${source}@${hash}`. */
  setDataUnchecked<Src extends AnySource>(
    source: Src,
    features: ReadonlyArray<Runtime.Feature<PropertiesOf<Src>>>,
    ref?: string
  ): void
  /**
   * The checked path: validates now, at the `Validation` level in context, and
   * queues the checked features. A replay doesn't check again; the hash proves
   * it is the same data.
   */
  load<Src extends AnySource>(source: Src, input: unknown, ref?: string): Effect.Effect<void, Validation.DataError>
  restyle(compiled: Compiled, ref: string): void
  camera(camera: Camera): void
  pointer(kind: "move" | "down" | "up" | "leave", x: number, y: number): void
  dispatch(event: Event): void
  tick(): Applied
  tape(): Tape
}

export interface RecordOptions {
  readonly library: Library
  /** The library reference of the style `live` starts with; it is added to the library. */
  readonly start: string
  readonly camera?: (camera: Camera) => void
  readonly hz?: number
}

export const record = (live: Runtime.Live, options: RecordOptions): Session => {
  const lib = options.library
  if (!lib.style(options.start)) lib.addStyle(options.start, live.compiled)
  const target: Target = { live, library: lib, ...(options.camera ? { camera: options.camera } : {}) }
  const events: Array<Entry> = []
  let queue: Array<Event> = []
  let frames = 0

  const session: Session = {
    get frames() {
      return frames
    },
    library: lib,
    dispatch: (event) => void queue.push(event),
    setState(key, value) {
      lib.state(key.name) ?? lib.addState(key)
      const encoded = Schema.encodeSync(key.schema as Schema.Codec<unknown, unknown>)(value)
      session.dispatch({ _tag: "SetState", key: key.name, value: encoded as Schema.Json })
    },
    setStatus(source, id, value) {
      const name = nameOf(value)
      if (!lib.status(name)) throw new TapeError({ frame: frames, message: `add Status "${name}" to the library before recording it` })
      session.dispatch({ _tag: "SetStatus", source: source.id, id, status: name, tag: value._tag })
    },
    setDataUnchecked(source, features, ref) {
      const hash = hashData(features)
      const name = ref ?? `${source.id}@${hash}`
      lib.addData(name, features as ReadonlyArray<Runtime.Feature<unknown>>)
      session.dispatch({ _tag: "Load", source: source.id, ref: name, hash, features: features.length })
    },
    load: (source, input, ref) =>
      Effect.gen(function*() {
        const level = yield* Validation.Validation
        const result = Validation.check(source, input, level)
        if (result._tag === "Err") return yield* Effect.fail(result.error)
        session.setDataUnchecked(source, result.value.features, ref)
      }),
    restyle(compiled, ref) {
      lib.addStyle(ref, compiled)
      session.dispatch({ _tag: "Restyle", ref, hash: hashStyle(compiled), target: compiled.target.name })
    },
    camera: (c) => session.dispatch({ _tag: "Camera", lng: c.lng, lat: c.lat, zoom: c.zoom }),
    pointer: (kind, x, y) => session.dispatch({ _tag: "Pointer", kind, x, y }),
    tick() {
      const frame = frames++
      const now = queue
      queue = []
      for (const event of now) {
        const entry = { frame, event }
        events.push(entry)
        apply(target, entry)
      }
      return { frame, events: now }
    },
    tape: () => ({ hz: options.hz ?? 60, frames, start: options.start, events: [...events] })
  }
  return session
}

// ── replay ───────────────────────────────────────────────────────────────────

/** One frame of a golden log: what went in, and the map calls that came out. */
export interface FrameLog {
  readonly frame: number
  readonly input: ReadonlyArray<string>
  readonly ops: ReadonlyArray<string>
}

/** Frames with events, as a map, so a player can step without scanning. */
const byFrame = (tape: Tape): ReadonlyMap<number, ReadonlyArray<Entry>> => {
  const out = new Map<number, Array<Entry>>()
  for (const e of ordered(tape).events) {
    const list = out.get(e.frame) ?? []
    list.push(e)
    out.set(e.frame, list)
  }
  return out
}

export interface Player {
  /** The next frame `step` plays. */
  readonly frame: number
  readonly done: boolean
  /** Play one frame; returns its log when the target is a recorder, otherwise empty `ops`. */
  step(): FrameLog
}

/**
 * Steps a tape against any target, one frame per `step()`. With `recorder`,
 * each frame's log carries the calls the recorder took.
 */
export const player = (tape: Tape, target: Target, recorder?: Recorder.Recorder): Player => {
  const frames = byFrame(tape)
  let frame = 0
  return {
    get frame() {
      return frame
    },
    get done() {
      return frame >= tape.frames
    },
    step() {
      const f = frame++
      const entries = frames.get(f) ?? []
      for (const e of entries) apply(target, e)
      return {
        frame: f,
        input: entries.map((e) => formatEvent(e.event)),
        ops: recorder ? recorder.take().map(Recorder.format) : []
      }
    }
  }
}

export interface ReplayOptions {
  /** Runs between frames: inject delays, allocation churn or a forced GC here. */
  readonly between?: (frame: number) => void | Promise<void>
}

/** A fresh `Recorder` attached to the tape's start style, as a `Target`. */
export const recorderTarget = (tape: Tape, lib: Library): { readonly target: Target; readonly recorder: Recorder.Recorder } => {
  const start = lib.style(tape.start)
  if (!start) throw new TapeError({ frame: -1, message: `no start style "${tape.start}" in the library` })
  const recorder = Recorder.make(start.spec)
  const live = Runtime.attach(recorder, start)
  recorder.take()
  return { recorder, target: { live, library: lib, camera: (c) => void (recorder.zoom = c.zoom) } }
}

/**
 * The golden log of a tape: replay it on a fresh `Recorder` and keep every
 * frame that had input or produced calls. Two goldens are equal exactly when
 * the session makes the same map calls in the same frames.
 */
export const golden = (tape: Tape, lib: Library): ReadonlyArray<FrameLog> => {
  const { target, recorder } = recorderTarget(tape, lib)
  const p = player(tape, target, recorder)
  const out: Array<FrameLog> = []
  while (!p.done) {
    const log = p.step()
    if (log.input.length || log.ops.length) out.push(log)
  }
  return out
}

/** `golden`, awaiting `between` after each frame: the chaos replay. */
export const goldenAsync = async (tape: Tape, lib: Library, options: ReplayOptions = {}): Promise<ReadonlyArray<FrameLog>> => {
  const { target, recorder } = recorderTarget(tape, lib)
  const p = player(tape, target, recorder)
  const out: Array<FrameLog> = []
  while (!p.done) {
    const log = p.step()
    if (log.input.length || log.ops.length) out.push(log)
    if (options.between) await options.between(log.frame)
  }
  return out
}

/** A golden log as text, one line per input (`>`) and call (`<`): what a snapshot file holds. */
export const formatGolden = (logs: ReadonlyArray<FrameLog>): string =>
  logs.flatMap((l) => [...l.input.map((i) => `${l.frame} > ${i}`), ...l.ops.map((o) => `${l.frame} < ${o}`)]).join("\n") + "\n"

/** The first frame at which two logs differ, or -1 when they are the same. */
export const firstDivergence = (a: ReadonlyArray<FrameLog>, b: ReadonlyArray<FrameLog>): number => {
  const key = (l: FrameLog) => JSON.stringify([l.input, l.ops])
  const ma = new Map(a.map((l) => [l.frame, key(l)]))
  const mb = new Map(b.map((l) => [l.frame, key(l)]))
  const frames = [...new Set([...ma.keys(), ...mb.keys()])].sort((x, y) => x - y)
  return frames.find((f) => ma.get(f) !== mb.get(f)) ?? -1
}

// ── editing ──────────────────────────────────────────────────────────────────

/**
 * A copy of `tape` that keeps every event before `frame` and replaces the rest
 * with `events` (each at `frame` or later). Its golden log equals the
 * original's up to `frame` and may differ from there.
 */
export const fork = (tape: Tape, frame: number, events: ReadonlyArray<Entry>, frames = tape.frames): Tape => {
  if (events.some((e) => e.frame < frame)) throw new TapeError({ frame, message: "a fork's events must start at the fork frame" })
  const last = events.reduce((m, e) => Math.max(m, e.frame + 1), 0)
  return ordered({
    hz: tape.hz,
    frames: Math.max(frames, last),
    start: tape.start,
    events: [...tape.events.filter((e) => e.frame < frame), ...[...events].sort((x, y) => x.frame - y.frame)]
  })
}

/** Keep the first `frames` frames. */
export const slice = (tape: Tape, frames: number): Tape => ({
  ...tape,
  frames: Math.min(frames, tape.frames),
  events: tape.events.filter((e) => e.frame < frames)
})

/**
 * The fewest events that leave a map where frame `frame` (inclusive) left it:
 * the last restyle, then the last load per source, state per key, status per
 * feature and camera. Pointer events are dropped. Every event is put at frame 0.
 *
 * Each of these events sets a value outright, so only the last one of a kind
 * matters, and kinds don't interfere in this order: a restyle keeps loaded data
 * and re-applies state on lowered targets.
 */
export const settle = (tape: Tape, frame: number): ReadonlyArray<Entry> => {
  const last = new Map<string, Event>()
  for (const { frame: f, event: e } of tape.events) {
    if (f > frame) break
    switch (e._tag) {
      case "Restyle":
        last.set("restyle", e)
        break
      case "Load":
        last.set(`load:${e.source}`, e)
        break
      case "SetState":
        last.set(`state:${e.key}`, e)
        break
      case "SetStatus":
        last.set(`status:${e.source}/${e.id}/${e.status}`, e)
        break
      case "Camera":
        last.set("camera", e)
        break
      case "Pointer":
        break
    }
  }
  const rank = { Restyle: 0, Load: 1, SetState: 2, SetStatus: 3, Camera: 4, Pointer: 5 } as const
  return [...last.values()].sort((a, b) => rank[a._tag] - rank[b._tag]).map((event) => ({ frame: 0, event }))
}

/**
 * Events that bring a map that played any part of `tape` to where frame
 * `frame` leaves it: reset everything the tape touches (start style, state keys
 * and statuses to their initial values), then `settle`. For scrubbing a live
 * map, where replaying from frame 0 would mean rebuilding it.
 */
export const seek = (tape: Tape, frame: number, lib: Library): ReadonlyArray<Entry> => {
  const start = lib.style(tape.start)
  if (!start) throw new TapeError({ frame, message: `no start style "${tape.start}" in the library` })
  const resets: Array<Event> = [{ _tag: "Restyle", ref: tape.start, hash: hashStyle(start), target: start.target.name }]
  const seen = new Set<string>()
  for (const { event: e } of tape.events) {
    if (e._tag === "SetState" && !seen.has(`s:${e.key}`)) {
      seen.add(`s:${e.key}`)
      const key = lib.state(e.key) ?? start.states.get(e.key)
      if (key) {
        const initial = Schema.encodeSync(key.schema as Schema.Codec<unknown, unknown>)(key.initial)
        resets.push({ _tag: "SetState", key: e.key, value: initial as Schema.Json })
      }
    }
    if (e._tag === "SetStatus" && !seen.has(`t:${e.source}/${e.id}/${e.status}`)) {
      seen.add(`t:${e.source}/${e.id}/${e.status}`)
      const status = lib.status(e.status)
      if (status) resets.push({ ...e, tag: status.initial })
    }
  }
  return [...resets.map((event) => ({ frame: 0, event })), ...settle(tape, frame)]
}
