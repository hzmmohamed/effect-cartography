/**
 * The COGP files the experiments read (experiments/cogp/data/, git-ignored):
 *
 * - `stops-50000.p<N>.cogp.parquet`: the demo's file with `--page-row-count N`
 *   (1024 is cogp's default), to see how page size moves bytes per viewport;
 * - `stops-50000.rg<N>.cogp.parquet`: `--row-group-size N`, for predicate
 *   pushdown (attribute statistics are per row group only; see docs/cogp.md);
 * - `stops-50000.wide.cogp.parquet`: plus 24 columns no style reads (a real
 *   dataset's width) and the baked columns of a second style version (v2);
 * - `stops-200000.cogp.parquet`: for the GPU column build (Q5).
 *
 * Every stops file also stores the named derivation `load` as `__load` (so
 * `gt(load, 1)` can push down) and the current plan's baked columns (tag v1).
 *
 *   node experiments/cogp/gen.ts
 */
import { Expr, Layer, Split, Style } from "@stagemap/style"
import { mkdirSync, statSync } from "node:fs"
import { cogpTag } from "../../apps/demo/src/backends/cogp.ts"
import { generate } from "../../apps/demo/src/data.ts"
import { byZoom, modeColor, onSelectedRoute } from "../../apps/demo/src/examples/staged/kit.ts"
import { load, stops } from "../../apps/demo/src/examples/staged/model.ts"
import { transit } from "../../apps/demo/src/examples/staged/style.ts"
import { plans } from "../../apps/demo/src/split/catalog.ts"
import { cogpBinary, convert, type GeoFeature, writeGeoParquet } from "../../apps/demo/scripts/cogp-tools.ts"
import { withBakedColumns } from "../../apps/demo/scripts/gen-cogp.ts"

const dir = new URL("data/", import.meta.url).pathname
mkdirSync(dir, { recursive: true })

/** A second style version: stops turn "warning" at 80% load, and grow up to load 2. Its feature-only parts differ. */
export const styleV2 = transit.pipe(
  Style.remove("stop-labels"),
  Style.remove("stop-dots"),
  Style.concat(Style.make(Layer.circle("stop-dots", stops, (stop) => ({
    radius: Expr.mul(byZoom(1.5, 6), Expr.add(0.5, Expr.clamp(load, 0, 2))),
    color: Expr.when(Expr.gt(load, 0.8), Expr.theme("warning"), modeColor(stop.mode)),
    strokeColor: Expr.theme("halo"),
    strokeWidth: 0.5,
    visibleWhen: onSelectedRoute(stop.route)
  }))))
)
export const splitV2 = Split.split(styleV2, { placement: "server" })
export const planV2 = JSON.parse(JSON.stringify(splitV2.plan)) as Split.Plan
export const tagV2 = "v2v2v2v2"

const rand = (seed: number) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647)

/** 24 columns no style reads: 8 strings (~30 chars), 8 doubles, 8 integers. */
const padding = (features: ReadonlyArray<GeoFeature>): Array<GeoFeature> => {
  const r = rand(7)
  const words = ["street", "market", "school", "mosque", "pharmacy", "bakery", "clinic", "kiosk", "garage", "office"]
  return features.map((f) => {
    const p: Record<string, unknown> = { ...f.properties }
    for (let i = 0; i < 8; i++) p[`note_${i}`] = Array.from({ length: 4 }, () => words[Math.floor(r() * words.length)]).join(" ")
    for (let i = 0; i < 8; i++) p[`metric_${i}`] = r() * 1000
    for (let i = 0; i < 8; i++) p[`count_${i}`] = Math.floor(r() * 5000)
    return { geometry: f.geometry, properties: p }
  })
}

const withLoad = (features: ReadonlyArray<GeoFeature>) =>
  features.map((f) => ({ geometry: f.geometry, properties: { ...f.properties, __load: (f.properties.riders as number) / (f.properties.capacity as number) } }))

const make = async (name: string, features: ReadonlyArray<GeoFeature>, args: ReadonlyArray<string> = []) => {
  const bin = await cogpBinary()
  const input = `${dir}${name}.in.parquet`
  const t0 = performance.now()
  writeGeoParquet(input, features)
  const t1 = performance.now()
  convert(bin, input, `${dir}${name}.cogp.parquet`, args)
  const t2 = performance.now()
  const bytes = statSync(`${dir}${name}.cogp.parquet`).size
  console.log(`${name}.cogp.parquet ${args.join(" ")}: ${(bytes / 1024).toFixed(0)} KB (write ${(t1 - t0).toFixed(0)} ms, convert ${(t2 - t1).toFixed(0)} ms)`)
  return { name, bytes, writeMs: t1 - t0, convertMs: t2 - t1 }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const base = (n: number) => withLoad(withBakedColumns(generate(n).stops as unknown as ReadonlyArray<GeoFeature>, plans.prestyled.sources.stops, cogpTag))
  const s50 = base(50_000)
  for (const p of [1024, 256, 128]) await make(`stops-50000.p${p}`, s50, ["--page-row-count", String(p)])
  for (const rg of [4096, 1024]) await make(`stops-50000.rg${rg}`, s50, ["--row-group-size", String(rg)])
  await make("stops-50000.narrow", s50)
  const wide = padding(withBakedColumns(s50, planV2.sources.stops, tagV2))
  await make("stops-50000.wide", wide)
  await make("stops-200000", withLoad(generate(200_000).stops as unknown as ReadonlyArray<GeoFeature>))
}
