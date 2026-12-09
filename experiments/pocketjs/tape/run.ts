/**
 * Toy 2: a map session as a tape.
 *
 *   node pocketjs/tape/run.ts            record the scripted journey, replay it three ways, fork it
 *   node pocketjs/tape/run.ts --assert   replay tape.json against the hashes in golden.json; exit 1 on the first divergent frame
 *
 * Writes tape/tape.json, tape/golden.json, tape/results.json and tape/shot-*.png.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { load, log, writePng } from "../lib/node.ts"
import { boot, firstDivergence, fork, H, maskAt, run, type Tape, type Trace, W } from "./Session.ts"

const here = new URL("./", import.meta.url).pathname
const modules = await load()
const BTN = modules.spec.BTN as Record<string, number>

/** The journey, in seconds: pan east, select the stop under the crosshair on the way, zoom in across a level, filter to one route, go dark, pan back. */
const script: ReadonlyArray<readonly [at: number, mask: number]> = [
  [0.0, 0],
  [0.2, BTN.RIGHT!],
  [0.95, BTN.RIGHT! | BTN.CROSS!],
  [1.0, BTN.RIGHT! | BTN.DOWN!],
  [1.4, 0],
  [1.5, BTN.RTRIGGER!],
  [2.9, 0],
  [3.0, BTN.SQUARE!],
  [3.1, 0],
  [3.6, BTN.LEFT!],
  [4.1, BTN.LEFT! | BTN.UP!],
  [4.6, BTN.TRIANGLE!],
  [4.7, BTN.LTRIGGER!],
  [5.5, 0]
]
const journey: Tape = { hz: 60, frames: 360, input: script.map(([at, mask]) => [Math.round(at * 60), mask]) }

const golden = (t: Trace) => t.frames.map((f) => `${f.pixels.toString(16).padStart(8, "0")}:${f.draw}`)

if (process.argv.includes("--assert")) {
  const tape = JSON.parse(readFileSync(`${here}tape.json`, "utf8")) as Tape
  const want = JSON.parse(readFileSync(`${here}golden.json`, "utf8")) as Array<string>
  const got = golden(await run(modules, tape))
  const at = got.findIndex((h, i) => h !== want[i])
  if (at >= 0 || got.length !== want.length) {
    log(`tape diverges from golden.json at frame ${at}`)
    process.exit(1)
  }
  log(`tape matches golden.json: ${got.length} frames`)
  process.exit(0)
}

const timed = async <A>(f: () => Promise<A>): Promise<[A, number]> => {
  const t = performance.now()
  const a = await f()
  return [a, +(performance.now() - t).toFixed(1)]
}

log("record")
const [recorded, recordMs] = await timed(() => run(modules, journey))

log("replay in a fresh core")
const [replayed, replayMs] = await timed(() => run(modules, journey))

log("replay under chaos: real sleeps, allocation churn, forced GC when available")
let seed = 7
const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
const gc = (globalThis as { gc?: () => void }).gc
const [chaos, chaosMs] = await timed(() =>
  run(modules, journey, async (f) => {
    if (f % 9 === 0) await sleep(Math.floor(random() * 6))
    const junk = Array.from({ length: 2000 }, (_, i) => ({ i, s: String(i * random()) }))
    void junk.length
    if (gc && f % 30 === 0) gc()
  })
)

log("fork at frame 150: same first 2.5 s, then go dark and pan north instead of filtering routes")
const forked = fork(journey, 150, [[150, BTN.TRIANGLE!], [156, BTN.UP!], [300, 0]])
const [branch] = await timed(() => run(modules, forked))

log("fork that changes nothing: the same input written with redundant entries")
const [same] = await timed(() => run(modules, fork(journey, 200, journey.input.filter(([f]) => f >= 200).flatMap((e) => [e, e]))))

// One frame of a tape, on demand: boot, step to it, read the pixels. (`tape.ts replay --png` in PocketJS.)
const frameAt = (tape: Tape, frame: number) => {
  const world = boot(modules)
  const mask = maskAt(tape)
  for (let f = 0; f <= frame; f++) world.step(mask(f))
  return world.pixels()
}
for (const f of [60, 170, 215, 300]) writePng(`${here}shot-frame-${f}.png`, frameAt(journey, f), W, H)
writePng(`${here}shot-fork-frame-300.png`, frameAt(forked, 300), W, H)

const maplibreOps = recorded.frames.reduce((n, f) => n + f.maplibre.length, 0)
const coreOps = recorded.frames.reduce((n, f) => n + f.calls, 0)
const busiest = recorded.frames.map((f, i) => ({ frame: i, calls: f.calls })).sort((a, b) => b.calls - a.calls).slice(0, 3)
const results = {
  pocketjs: "0.17.0",
  node: process.version,
  tape: { frames: journey.frames, seconds: journey.frames / 60, entries: journey.input.length, bytes: JSON.stringify(journey).length },
  record: { ms: recordMs },
  replay: { ms: replayMs, firstDivergence: firstDivergence(recorded, replayed), finalPixelsEqual: Buffer.compare(recorded.finalPixels, replayed.finalPixels) === 0 },
  chaos: { ms: chaosMs, forcedGc: gc !== undefined, firstDivergence: firstDivergence(recorded, chaos) },
  fork: { at: 150, firstDivergence: firstDivergence(recorded, branch), finalModel: branch.final },
  redundantFork: { firstDivergence: firstDivergence(recorded, same) },
  distinctFrames: new Set(recorded.frames.map((f) => f.pixels)).size,
  finalModel: recorded.final,
  coreOps,
  /** Level changes rebuild the tree: these frames carry almost every op of the session. */
  busiestFrames: busiest,
  maplibreOps,
  maplibreLog: recorded.frames.flatMap((f, i) => f.maplibre.map((op) => `${i}: ${op.length > 110 ? `${op.slice(0, 110)}…` : op}`))
}
writeFileSync(`${here}tape.json`, JSON.stringify(journey) + "\n")
writeFileSync(`${here}golden.json`, JSON.stringify(golden(recorded)) + "\n")
writeFileSync(`${here}results.json`, JSON.stringify(results, null, 2) + "\n")
log(JSON.stringify({ ...results, maplibreLog: `${results.maplibreLog.length} lines` }, null, 1))
if (results.replay.firstDivergence !== -1 || results.chaos.firstDivergence !== -1 || results.redundantFork.firstDivergence !== -1) process.exit(1)
if (!existsSync(`${here}golden.json`)) process.exit(1)
