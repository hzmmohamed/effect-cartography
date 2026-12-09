/**
 * Build step for the Backends page: pre-styled tiles with no tile server.
 *
 * For each dataset (10k, 50k stops) and tileset (stops, routes):
 * - bakes every tile from z0 to z14 over the data with the Split plan
 *   (`prestyled` tier) into a PMTiles archive, stamped with the plan's hash;
 * - writes the raw features as an indexed FlatGeobuf file.
 *
 * Output goes to public/backends/ (git-ignored), so `vite` serves it and
 * `vite build` copies it. The Vite plugin runs this with `--if-stale` on start:
 * it does nothing when the manifest's version matches the current plans.
 *
 *   pnpm --filter demo gen:backends
 */
import { FlatGeobuf, PMTiles } from "@stagemap/tiles"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { generate } from "../src/data.ts"
import { datasets, type Manifest, tilesets, version } from "../src/backends/assets.ts"
import { catalog } from "../src/split/catalog.ts"

const out = new URL("../public/backends/", import.meta.url)
const manifestPath = new URL("manifest.json", out)

if (process.argv.includes("--if-stale") && existsSync(manifestPath)) {
  const m = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest
  if (m.version === version) process.exit(0)
  console.log(`[gen-backends] plans changed (${m.version} → ${version}): re-baking`)
}

const t0 = performance.now()
mkdirSync(out, { recursive: true })
const files: Array<Manifest["files"][number]> = []

/** Tiles covering `bbox` at zoom z. */
const cover = (bbox: readonly [number, number, number, number], z: number) => {
  const n = 2 ** z
  const tx = (lng: number) => Math.min(n - 1, Math.max(0, Math.floor(((lng + 180) / 360) * n)))
  const ty = (lat: number) => {
    const r = (lat * Math.PI) / 180
    return Math.min(n - 1, Math.max(0, Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n)))
  }
  const out: Array<{ z: number; x: number; y: number }> = []
  for (let x = tx(bbox[0]); x <= tx(bbox[2]); x++) for (let y = ty(bbox[3]); y <= ty(bbox[1]); y++) out.push({ z, x, y })
  return out
}

const bboxOf = (coords: Iterable<readonly [number, number]>) => {
  const b: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity]
  for (const [x, y] of coords) b[0] = Math.min(b[0], x), b[1] = Math.min(b[1], y), b[2] = Math.max(b[2], x), b[3] = Math.max(b[3], y)
  return b
}

for (const n of datasets) {
  const dataset = String(n)
  const net = generate(n)
  const tiler = catalog(dataset)
  for (const source of tilesets) {
    const features = source === "stops" ? net.stops : net.routes
    const coords = source === "stops" ? net.stops.map((s) => s.geometry.coordinates) : net.routes.flatMap((r) => r.geometry.coordinates)
    const bbox = bboxOf(coords)

    const tiles = []
    for (let z = 0; z <= 14; z++) {
      for (const t of cover(bbox, z)) {
        const tile = tiler.getTile({ source, tier: "prestyled", ...t })
        if (Object.values(tile.layers).some((k) => k > 0)) tiles.push({ ...t, bytes: tile.bytes })
      }
    }
    const archive = await PMTiles.write(tiles, {
      bounds: bbox,
      metadata: {
        name: `${source} (${dataset} stops), pre-styled`,
        vector_layers: tiler.layersOf(source).map((id) => ({ id, fields: {} })),
        stagemap: { tier: "prestyled", version, dataset, source } satisfies PMTiles.StagemapMetadata
      }
    })
    const pm = `${source}-${dataset}.prestyled.pmtiles`
    writeFileSync(new URL(pm, out), archive)
    files.push({ file: pm, bytes: archive.byteLength, tiles: tiles.length })

    const fgb = FlatGeobuf.write(features as unknown as ReadonlyArray<FlatGeobuf.WriteFeature>)
    const fg = `${source}-${dataset}.fgb`
    writeFileSync(new URL(fg, out), fgb)
    files.push({ file: fg, bytes: fgb.byteLength, features: features.length })
    console.log(`[gen-backends] ${pm}: ${tiles.length} tiles, ${(archive.byteLength / 1024).toFixed(0)} KB · ${fg}: ${(fgb.byteLength / 1024).toFixed(0)} KB`)
  }
}

const manifest: Manifest = { version, generatedAt: new Date().toISOString(), ms: Math.round(performance.now() - t0), files }
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
console.log(`[gen-backends] done in ${manifest.ms} ms → public/backends/ (style version ${version})`)
