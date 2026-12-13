/**
 * Build step for the Backends page's COGP option: one Cloud-Optimized GeoParquet
 * file per dataset (10k, 50k stops) and tileset (stops, routes), in
 * public/backends/ next to the PMTiles and FlatGeobuf files.
 *
 * Each file holds the raw fields, plus the Split plan's baked properties for
 * the current style version as extra columns (`<property>__<tag>`, tag = the
 * plan hash's first 8 digits). A client of another style version finds no
 * columns for its tag, and the backend refuses the file (the fallback serves).
 *
 * Steps: features → GeoParquet 1.1 (hyparquet-writer) → `cogp convert` (levels
 * of detail, STR packing, bbox covering, Page Indexes) → `cogp validate`.
 * The `cogp` CLI is $COGP, `cogp` on PATH, or the pinned release binary
 * (downloaded once, SHA-256 checked; see cogp-tools.ts).
 *
 *   pnpm --filter demo gen:cogp            # --if-stale: only when the plans changed
 */
import { Split } from "@stagemap/style"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { type CogpManifest, cogpTag } from "../src/backends/cogp.ts"
import { datasets, tilesets, version } from "../src/backends/assets.ts"
import { generate } from "../src/data.ts"
import { plans } from "../src/split/catalog.ts"
import { cogpBinary, COGP_VERSION, convert, type GeoFeature, writeGeoParquet } from "./cogp-tools.ts"

const out = new URL("../public/backends/", import.meta.url)
const manifestPath = new URL("cogp-manifest.json", out)

/** Raw features plus the plan's derived and baked properties, as `<property>__<tag>` columns. */
export const withBakedColumns = (
  features: ReadonlyArray<GeoFeature>,
  source: Split.PlanSource | undefined,
  tag: string
): Array<GeoFeature> => {
  if (!source) return [...features]
  const bake = Split.baker(source)
  return features.map((f) => {
    const baked = bake(f.properties)
    return {
      geometry: f.geometry,
      properties: { ...f.properties, ...Object.fromEntries(Object.entries(baked).map(([k, v]) => [`${k}__${tag}`, v])) }
    }
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes("--if-stale") && existsSync(manifestPath)) {
    const m = JSON.parse(readFileSync(manifestPath, "utf8")) as CogpManifest
    if (m.version === version) process.exit(0)
    console.log(`[gen-cogp] plans changed (${m.version} → ${version}): re-baking`)
  }
  const t0 = performance.now()
  const bin = await cogpBinary()
  mkdirSync(out, { recursive: true })
  const work = new URL("../node_modules/.cache/cogp/work/", import.meta.url).pathname
  mkdirSync(work, { recursive: true })
  const files: Array<CogpManifest["files"][number]> = []
  for (const n of datasets) {
    const net = generate(n)
    for (const source of tilesets) {
      const features = (source === "stops" ? net.stops : net.routes) as unknown as ReadonlyArray<GeoFeature>
      const input = `${work}${source}-${n}.parquet`
      writeGeoParquet(input, withBakedColumns(features, plans.prestyled.sources[source], cogpTag))
      const file = `${source}-${n}.cogp.parquet`
      convert(bin, input, new URL(file, out).pathname)
      const bytes = readFileSync(new URL(file, out)).byteLength
      files.push({ file, bytes, features: features.length })
      console.log(`[gen-cogp] ${file}: ${features.length} features, ${(bytes / 1024).toFixed(0)} KB`)
    }
  }
  const manifest: CogpManifest = { version, tag: cogpTag, cogp: COGP_VERSION, generatedAt: new Date().toISOString(), ms: Math.round(performance.now() - t0), files }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  console.log(`[gen-cogp] done in ${manifest.ms} ms → public/backends/ (style version ${version}, column tag ${cogpTag})`)
}
