/**
 * The gpu target's one pass over the data: each feature-tier attribute of the
 * stop layer, evaluated per feature by `Evaluate.node` (a tree walk) or by a
 * closure compiled once (`Gpu.Closure`, what `Columns.build` uses), and the
 * whole `Columns.build` (attributes, encoding, positions, vertex columns).
 *
 *   node scripts/bench-gpu-attributes.ts      (Node, 50k and 200k stops)
 */
import { Evaluate, Gpu } from "@stagemap/style"
import { Bench } from "tinybench"
import { generate } from "../src/data.ts"
import { compile } from "../src/gpu/driver.ts"

const plan = compile({ target: "gpu", instanced: "off" }, "light").gpu!.layers.find((l) => l.id === "stop-dots")!
console.log(`stop-dots: ${plan.attributes.length} attributes: ${plan.attributes.map((a) => a.label).join(" | ")}`)
for (const n of [50_000, 200_000]) {
  const rows = generate(n).stops
  const props = rows.map((r) => r.properties as unknown as Readonly<Record<string, unknown>>)
  const fns = plan.attributes.map((a) => Gpu.Closure.compile(a.node))
  const bench = new Bench({ time: 600, warmup: true })
  bench
    .add(`Evaluate.node, ${plan.attributes.length} attributes × ${n}`, () => {
      for (const p of props) for (const a of plan.attributes) Evaluate.node(a.node, { properties: p })
    })
    .add(`compiled closures, ${plan.attributes.length} attributes × ${n}`, () => {
      for (const p of props) for (const f of fns) f(p)
    })
    .add(`Columns.build (everything an upload needs) × ${n}`, () => {
      Gpu.Columns.build(plan, new Gpu.Encode.Dictionary(plan.dictionary), rows)
    })
  await bench.run()
  console.table(bench.tasks.map((t) => ({ task: t.name, meanMs: (t.result as any).latency.mean.toFixed(2), rme: `${(t.result as any).latency.rme.toFixed(1)}%` })))
}
