/**
 * A "minimum device" verdict for each lowering, from the numbers the toys
 * measured. The budgets are not ours: they are the gates PocketJS's AX333
 * benchmark applies to an app on a real 333 MHz PSP (`ax333/lib/difficulty.ts`,
 * `DIFFICULTY_PRESETS`): operations per idle frame, operations per active
 * frame, and live nodes.
 *
 *   node pocketjs/budget.ts        (after target/run.ts, tape/run.ts and cook/run.ts)
 *
 * Writes budget.json. This is what a `budget` section of the compiler's cost
 * report would say, if the compiler knew the device.
 */
import { readFileSync, writeFileSync } from "node:fs"

const here = new URL("./", import.meta.url).pathname
const read = (path: string) => JSON.parse(readFileSync(`${here}${path}`, "utf8"))
const log = (...xs: Array<unknown>) => process.stdout.write(`${xs.join(" ")}\n`)

/** ax333/lib/difficulty.ts at 2026-12-09. */
const gates = {
  standard: { idle: 12, active: 220, nodes: 400 },
  hard: { idle: 1, active: 25, nodes: 145 },
  extreme: { idle: 0, active: 18, nodes: 125 }
} as const

const sum = (calls: Record<string, number>) => Object.values(calls).reduce((a, b) => a + b, 0)
const target = read("target/results.json").rows[0]
const tape = read("tape/results.json")
const cooked = read("cook/results.json").rows[0]

interface Lowering {
  readonly name: string
  readonly nodes: number
  /** Operations in a frame where nothing changes. */
  readonly idle: number
  /** Operations in a frame of each interaction. */
  readonly active: Readonly<Record<string, number>>
  readonly note: string
}

const lowerings: ReadonlyArray<Lowering> = [
  {
    name: `node tree (${target.stops} stops, 12 routes)`,
    nodes: target.nodes + 38,
    idle: 0,
    active: {
      pan: sum(target.camera.calls),
      "route filter": sum(target.state.calls),
      "hover + select": sum(target.status.calls),
      theme: sum(target.theme.calls),
      "level change": tape.busiestFrames[0].calls
    },
    note: "one node per stop and per line segment, 36 group nodes, world and background"
  },
  {
    name: `cooked tiles (${cooked.stops} stops, 12 routes)`,
    nodes: cooked.core.pan.maxResidentTiles + 2,
    idle: 0,
    active: {
      pan: 3,
      "pan across a tile edge": cooked.core.pan.maxCalls,
      "route filter": sum(cooked.core.theme.calls),
      theme: sum(cooked.core.theme.calls)
    },
    note: "one image node per tile on screen; theme and route filter re-upload those tiles with a new palette"
  }
]

const verdicts = lowerings.map((l) => ({
  ...l,
  gates: Object.fromEntries(Object.entries(gates).map(([name, g]) => [name, {
    nodes: l.nodes <= g.nodes,
    idle: l.idle <= g.idle,
    active: Object.fromEntries(Object.entries(l.active).map(([k, v]) => [k, v <= g.active]))
  }]))
}))

for (const v of verdicts) {
  log(`\n${v.name}: ${v.nodes} nodes, idle ${v.idle} ops; ${Object.entries(v.active).map(([k, n]) => `${k} ${n}`).join(", ")}`)
  for (const [name, g] of Object.entries(v.gates)) {
    const failing = [...(g.nodes ? [] : ["nodes"]), ...(g.idle ? [] : ["idle"]), ...Object.entries(g.active).filter(([, ok]) => !ok).map(([k]) => k)]
    log(`  ${name.padEnd(8)} ${failing.length ? `over budget: ${failing.join(", ")}` : "fits"}`)
  }
}
writeFileSync(`${here}budget.json`, JSON.stringify({ gates, verdicts }, null, 2) + "\n")
