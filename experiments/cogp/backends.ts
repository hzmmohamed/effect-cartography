/**
 * Q1 in Node, bytes and requests exact: the Backends page's viewport (800×500
 * at the Cairo centre) at z12 and z14, every tile of `stops` and `routes` in
 * the `prestyled` tier, cold (a fresh backend, nothing read yet), for:
 *
 * - COGP as the demo wires it: the style picks columns and filter, every level (no layer opts in to thinning);
 * - the same, thinned: the tile's level of detail (what @cogp/maplibre reads);
 * - COGP reading every column, complete (what a reader with no style would do);
 * - FlatGeobuf and PMTiles, as on the Backends page.
 *
 * Reads public/backends/ (run `pnpm --filter demo gen:backends` and `gen:cogp`).
 *
 *   node experiments/cogp/backends.ts      → experiments/cogp/out/backends.json
 */
import { FlatGeobuf, PMTiles, type TileService } from "@stagemap/tiles"
import { Cogp, CogpAccess } from "@stagemap/tiles/cogp"
import * as Effect from "effect/Effect"
import { mkdirSync, writeFileSync } from "node:fs"
import { version } from "../../apps/demo/src/backends/assets.ts"
import { accessOptions } from "../../apps/demo/src/backends/cogp.ts"
import { center } from "../../apps/demo/src/data.ts"
import { plans } from "../../apps/demo/src/split/catalog.ts"
import { clusters } from "../../apps/demo/src/split/style.ts"
import { fileFetch, kb, ms, viewportTiles } from "./lib.ts"

const root = new URL("../../apps/demo/public/backends/", import.meta.url).pathname
const url = (name: string) => `http://files/${name}`

const make = (kind: string, f: typeof fetch, reads: Array<Cogp.ReadStats>) => {
  switch (kind) {
    case "cogp (style)":
      return Cogp.make({
        url: (r) => url(`${r.source}-${r.dataset}.cogp.parquet`), fetch: f, version,
        plans: CogpAccess.bakedPlans(plans, [clusters.spec]), clusters: [clusters.spec],
        access: CogpAccess.fromStyle(accessOptions()), onRead: (s) => reads.push(s)
      })
    case "cogp (style, thinned)":
      // the tile's level of detail even where the style draws every stop: what COGP's own MapLibre plugin reads
      return Cogp.make({
        url: (r) => url(`${r.source}-${r.dataset}.cogp.parquet`), fetch: f, version,
        plans: CogpAccess.bakedPlans(plans, [clusters.spec]), clusters: [clusters.spec],
        access: CogpAccess.fromStyle(accessOptions({ lod: "tile" })), onRead: (s) => reads.push(s)
      })
    case "cogp (all columns)":
      // no projection: every raw and baked column; complete level
      return Cogp.make({
        url: (r) => url(`${r.source}-${r.dataset}.cogp.parquet`), fetch: f, version,
        plans: CogpAccess.bakedPlans(plans, [clusters.spec]), clusters: [clusters.spec],
        access: CogpAccess.fromStyle(accessOptions({ project: false, lod: "complete" })), onRead: (s) => reads.push(s)
      })
    case "flatgeobuf":
      return FlatGeobuf.make({ url: (r) => url(`${r.source}-${r.dataset}.fgb`), plans, clusters: [clusters.spec], version, mergeGap: 16_384, fetch: f })
    case "pmtiles":
      return PMTiles.make({ tier: "prestyled", version, url: (r) => url(`${r.source}-${r.dataset}.prestyled.pmtiles`), fetch: f })
  }
  throw new Error(kind)
}

const rows: Array<Record<string, unknown>> = []
for (const stops of [10_000, 50_000]) {
  for (const z of [12, 14]) {
    for (const kind of ["cogp (style)", "cogp (style, thinned)", "cogp (all columns)", "flatgeobuf", "pmtiles"]) {
      const { fetch: f, wire } = fileFetch(root)
      const reads: Array<Cogp.ReadStats> = []
      const backend = make(kind, f, reads) as { getTile: (r: TileService.TileRequest) => Effect.Effect<{ bytes: Uint8Array; ms: number; layers: Record<string, number> }, unknown> }
      const requests = ["stops", "routes"].flatMap((source) =>
        viewportTiles(center, z).map((t) => ({ ...t, source, dataset: String(stops), tier: "prestyled" as const }))
      )
      const t0 = performance.now()
      const tiles = await Promise.all(requests.map((r) => Effect.runPromise(backend.getTile(r))))
      const wall = performance.now() - t0
      const features = tiles.reduce((n, t) => n + Object.values(t.layers).reduce((a, b) => a + b, 0), 0)
      rows.push({
        stops, z, backend: kind, tiles: tiles.length, kB: kb(wire.bytes), requests: wire.requests, wallMs: ms(wall),
        tileKB: kb(tiles.reduce((n, t) => n + t.bytes.byteLength, 0)), features,
        ...(reads.length ? {
          readMs: ms(reads.reduce((n, r) => n + r.readMs, 0)),
          cutMs: ms(reads.reduce((n, r) => n + r.tileMs, 0)),
          rowsRead: reads.reduce((n, r) => n + r.rows, 0),
          level: [...new Set(reads.filter((r) => r.request.source === "stops").map((r) => `${r.level + 1}/${r.levels}`))].join(","),
          columns: [...new Set(reads.filter((r) => r.request.source === "stops").map((r) => r.columns.length))].join(",")
        } : {})
      })
      console.log(JSON.stringify(rows.at(-1)))
    }
  }
}
console.table(rows)
mkdirSync(new URL("out/", import.meta.url), { recursive: true })
writeFileSync(new URL("out/backends.json", import.meta.url), JSON.stringify({ generatedAt: new Date().toISOString(), rows }, null, 2))
