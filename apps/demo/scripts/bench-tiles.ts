/**
 * Node benchmark for the Split page: what each tier costs where tiles are made
 * (index build, time per tile, bytes per tile) and what it leaves the client
 * (raw-tier derivation, style size, per-feature expression nodes).
 * Writes src/generated/bench-tiles.json.
 *
 *   pnpm bench:tiles
 */
import { Compile, Split } from "@stagemap/style"
import { Protocol, Tiler, TileService, Vector } from "@stagemap/tiles"
import { writeFileSync } from "node:fs"
import { cpus } from "node:os"
import { center, generate } from "../src/data.ts"
import { palettes } from "../src/examples/palettes.ts"
import { plans } from "../src/split/catalog.ts"
import { clusters, onServer, style } from "../src/split/style.ts"

const tileAt = (lng: number, lat: number, z: number) => {
  const n = 2 ** z
  const r = (lat * Math.PI) / 180
  return { z, x: Math.floor(((lng + 180) / 360) * n), y: Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n) }
}
/** The 3×3 tiles around the demo's centre: roughly one viewport. */
const viewport = (z: number) => {
  const c = tileAt(center[0], center[1], z)
  return [-1, 0, 1].flatMap((dx) => [-1, 0, 1].map((dy) => ({ z, x: c.x + dx, y: c.y + dy })))
}
const median = (xs: Array<number>) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!
const mean = (xs: Array<number>) => xs.reduce((s, x) => s + x, 0) / Math.max(1, xs.length)

const clientDerivations = { stops: Compile.compileSync(style, palettes.light).sources.get("stops")!.derivations }
const zooms = [10, 12, 14]
const rows: Array<Record<string, unknown>> = []

for (const n of [10_000, 50_000]) {
  const net = generate(n)
  const geojsonBytes = JSON.stringify({ type: "FeatureCollection", features: net.stops.map((s) => ({ type: "Feature", ...s })) }).length
  for (const tier of TileService.tiers) {
    // a fresh tiler per tier, so the index build is measured, not cached
    const tiler = Tiler.make({ data: { stops: net.stops, routes: net.routes }, plans, clusters: [clusters.spec] })
    const indexMs = tiler.warm(tier, "stops")
    for (const z of zooms) {
      const cutMs: Array<number> = []
      const bytes: Array<number> = []
      const features: Array<number> = []
      const clientMs: Array<number> = []
      for (const t of viewport(z)) {
        const samples = [0, 1, 2, 3, 4].map(() => tiler.getTile({ source: "stops", tier, ...t }))
        const tile = samples[0]!
        cutMs.push(median(samples.map((s) => s.ms)))
        bytes.push(tile.bytes.byteLength)
        features.push(Object.values(tile.layers).reduce((s, k) => s + k, 0))
        if (tier === "raw") {
          const t0 = performance.now()
          for (let i = 0; i < 3; i++) Protocol.deriveOnClient(tile.bytes, clientDerivations)
          clientMs.push((performance.now() - t0) / 3)
        }
      }
      rows.push({
        stops: n,
        tier,
        z,
        indexMs: +indexMs.toFixed(1),
        cutMsMean: +mean(cutMs).toFixed(3),
        bytesPerTile: Math.round(mean(bytes)),
        featuresPerTile: Math.round(mean(features)),
        clientMsPerTile: tier === "raw" ? +mean(clientMs).toFixed(3) : 0,
        geojsonBytes
      })
    }
  }
}

const config = (tier: TileService.Tier) =>
  Vector.vectorize(Compile.compileSync(tier === "prestyled" ? onServer.client : style, palettes.light), {
    stops: { url: `stagemap://stops/{z}/{x}/{y}?tier=${tier}&dataset=10000`, layers: ["stops", "stop-clusters"] },
    routes: { url: `stagemap://routes/{z}/{x}/{y}?tier=${tier}&dataset=10000`, layers: ["routes"] }
  })
const client = Object.fromEntries(TileService.tiers.map((t) => [t, Split.clientCost(config(t).spec)]))

let t0 = performance.now()
for (let i = 0; i < 200; i++) Split.split(style, { placement: "server" })
const splitMs = (performance.now() - t0) / 200

const out = {
  generatedAt: new Date().toISOString(),
  env: { node: process.version, cpu: cpus()[0]?.model ?? "?" },
  splitMs: +splitMs.toFixed(4),
  planBytes: JSON.stringify(onServer.plan).length,
  baked: onServer.plan.sources.stops?.bake.map((b) => ({ property: b.property, usedBy: b.usedBy, tokens: b.tokens })) ?? [],
  client,
  rows
}
writeFileSync(new URL("../src/generated/bench-tiles.json", import.meta.url), JSON.stringify(out, null, 2))
console.table(rows)
console.table(client)
console.log({ splitMs: out.splitMs, planBytes: out.planBytes })
