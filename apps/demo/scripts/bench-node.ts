/**
 * Node benchmarks: what the abstraction costs (compile, evaluate) and what each
 * interaction asks MapLibre to do. Writes src/generated/bench-node.json.
 *
 *   pnpm bench
 */
import { createExpression, diff, latest } from "@maplibre/maplibre-gl-style-spec"
import { Compile, Evaluate, Expr, Style } from "@stagemap/style"
import { readFileSync, writeFileSync } from "node:fs"
import { cpus } from "node:os"
import { Bench } from "tinybench"
import { generate } from "../src/data.ts"
import { palettes } from "../src/examples/palettes.ts"
import { rawStyle } from "../src/examples/raw/style.ts"
import { accessible, byZoom } from "../src/examples/staged/kit.ts"
import { load } from "../src/examples/staged/model.ts"
import { transit } from "../src/examples/staged/style.ts"

const here = new URL("..", import.meta.url)
const opts = { transition: { duration: 0, delay: 0 } }
const compile = (theme: "light" | "dark", wide = false) =>
  Compile.compileSync(wide ? transit.pipe(accessible) : transit, palettes[theme], opts)

// ── 1. cost of the abstraction ───────────────────────────────────────────────

const big = Style.concatAll(
  ...Array.from({ length: 20 }, (_, i) => Style.mapLayers(transit, (l) => ({ ...l, id: `${l.id}-${i}` })))
)
const radius = Expr.mul(byZoom(1.5, 6), Expr.add(0.5, Expr.clamp(load, 0, 1.5)))
const radiusJSON = (compile("light").spec.layers.find((l) => l.id === "stop-dots") as any).paint["circle-radius"]
const ml = createExpression(radiusJSON, "layers[3].paint.circle-radius", (latest as any).paint_circle["circle-radius"])
if (ml.result !== "success") throw new Error("expression did not parse")
const net = generate(10_000)
const props = net.stops.map((s) => ({ ...s.properties, __load: s.properties.riders / s.properties.capacity }))

const bench = new Bench({ time: 400, warmup: true })
bench
  .add("raw: build style JSON (function call)", () => rawStyle(palettes.light, { route: null, wide: false }))
  .add("stagemap: compile transit style (6 layers)", () => compile("light"))
  .add("stagemap: compile 120-layer style", () => Compile.compileSync(big, palettes.light))
  .add("stagemap: Evaluate radius × 10k stops (JS)", () => {
    for (const p of props) Evaluate.evaluate(radius, { zoom: 13, properties: p })
  })
  .add("MapLibre: evaluate radius × 10k stops", () => {
    for (const p of props) ml.value.evaluate({ zoom: 13 } as any, { type: "Point", properties: p } as any)
  })
await bench.run()

const timings = bench.tasks.map((t) => {
  const r = t.result as any
  return { name: t.name, meanMs: r.latency.mean, p99Ms: r.latency.p99, rme: r.latency.rme, samples: r.latency.samples?.length ?? r.latency.samplesCount }
})

// ── 2. what each interaction asks MapLibre to do ─────────────────────────────

const diffOps = (a: any, b: any) => {
  const cmds = diff(a, b)
  const counts: Record<string, number> = {}
  for (const c of cmds) counts[c.command] = (counts[c.command] ?? 0) + 1
  return { total: cmds.length, counts }
}

const rawOff = { route: null, wide: false }
const work = [
  {
    interaction: "Filter to one route",
    raw: { calls: "4 × setFilter", retiledSources: 2, note: "every setFilter reloads its layer's source (style.ts _updateLayer → 'reload')" },
    staged: {
      calls: "1 × setGlobalStateProperty",
      retiledSources: 0,
      note: `paint strategy: ${compile("light").report.state[0]?.cost} repaint · filter strategy: ${Compile.compileSync(transit, palettes.light, { visibleWhen: "filter" }).report.state[0]?.cost} (2 sources)`
    }
  },
  {
    interaction: "Select a stop",
    raw: { calls: "1 × setFilter (highlight layer)", retiledSources: 1, note: "the usual 'selected' layer pattern" },
    staged: { calls: "≤ 2 × setFeatureState", retiledSources: 0, note: "Status → feature-state" }
  },
  {
    interaction: "Hover a stop",
    raw: { calls: "≤ 2 × setFeatureState", retiledSources: 0, note: "already the cheap path" },
    staged: { calls: "≤ 2 × setFeatureState", retiledSources: 0, note: "same mechanism" }
  },
  {
    interaction: "Switch theme",
    raw: { calls: "setStyle(diff)", retiledSources: 0, ...diffOps(rawStyle(palettes.light, rawOff), rawStyle(palettes.dark, rawOff)) },
    staged: { calls: "setStyle(diff)", retiledSources: 0, ...diffOps(compile("light").spec, compile("dark").spec) }
  },
  {
    interaction: "Wider lines (accessibility)",
    raw: { calls: "setStyle(diff)", retiledSources: 0, ...diffOps(rawStyle(palettes.light, rawOff), rawStyle(palettes.light, { ...rawOff, wide: true })) },
    staged: { calls: "setStyle(diff)", retiledSources: 0, ...diffOps(compile("light").spec, compile("light", true).spec) }
  }
]

// ── 3. code size ─────────────────────────────────────────────────────────────

const sloc = (rel: string) =>
  readFileSync(new URL(rel, here), "utf8")
    .split("\n")
    .filter((l) => l.trim() && !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/*"))
    .length
const code = {
  raw: { style: sloc("src/examples/raw/style.ts"), wiring: sloc("src/examples/raw/controller.ts") },
  staged: {
    style: sloc("src/examples/staged/model.ts") + sloc("src/examples/staged/kit.ts") + sloc("src/examples/staged/style.ts"),
    wiring: sloc("src/examples/staged/controller.ts")
  },
  compiledJSONBytes: JSON.stringify(compile("light").spec).length,
  rawJSONBytes: JSON.stringify(rawStyle(palettes.light, rawOff)).length
}

const out = {
  generatedAt: new Date().toISOString(),
  env: { node: process.version, cpu: cpus()[0]?.model ?? "?" },
  timings,
  work,
  code
}
writeFileSync(new URL("src/generated/bench-node.json", here), JSON.stringify(out, null, 2))
console.table(timings.map((t) => ({ name: t.name, "mean ms": t.meanMs.toFixed(4), "p99 ms": t.p99Ms.toFixed(4) })))
console.table(work.map((w) => ({ interaction: w.interaction, raw: `${w.raw.calls} → ${w.raw.retiledSources} re-tiled`, staged: `${w.staged.calls} → ${w.staged.retiledSources} re-tiled` })))
console.log(code)
