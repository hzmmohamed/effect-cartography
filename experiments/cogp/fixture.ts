/**
 * The COGP files packages/tiles' tests read (committed: tests don't need the cogp CLI):
 * the test fixture's 3,000 stops, with the fixture style's baked columns (tag `t1`)
 * and `__load`, converted twice: with cogp's defaults, and with 256-row row groups
 * (so row-group statistics have something to prune).
 *
 *   node experiments/cogp/fixture.ts
 */
import { Split } from "@stagemap/style"
import { mkdirSync } from "node:fs"
import { cogpBinary, convert, type GeoFeature, writeGeoParquet } from "../../apps/demo/scripts/cogp-tools.ts"
import { withBakedColumns } from "../../apps/demo/scripts/gen-cogp.ts"
import { data, style } from "../../packages/tiles/test/fixture.ts"

const dir = new URL("../../packages/tiles/test/fixtures/", import.meta.url).pathname
mkdirSync(dir, { recursive: true })
const plan = Split.split(style, { placement: "server" }).plan
const features = withBakedColumns(data(3000) as unknown as ReadonlyArray<GeoFeature>, plan.sources.stops, "t1")
  .map((f) => ({ geometry: f.geometry, properties: { ...f.properties, __load: (f.properties.riders as number) / (f.properties.capacity as number) } }))
const bin = await cogpBinary()
const input = new URL("data/fixture.in.parquet", import.meta.url).pathname
writeGeoParquet(input, features)
convert(bin, input, `${dir}stops.cogp.parquet`)
convert(bin, input, `${dir}stops.rg256.cogp.parquet`, ["--row-group-size", "256"])
console.log(`wrote ${dir}stops.cogp.parquet and stops.rg256.cogp.parquet`)
