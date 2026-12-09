/**
 * Node benchmark for the Pick page: what a pick tile costs where tiles are made.
 * For the 3×3 tiles around the centre, pre-styled tier: the vector tiles' cut
 * time and bytes, then decode + rasterize + encode time, bytes before and after
 * gzip, palette size and truncated pixels, per data size and level.
 * Writes src/generated/bench-pick-tiles.json. Prints progress as it goes.
 *
 *   pnpm bench:pick-tiles
 */
import { PickTile, Raster } from "@stagemap/pick"
import { TileService } from "@stagemap/tiles"
import * as Effect from "effect/Effect"
import { writeFileSync } from "node:fs"
import { cpus } from "node:os"
import { center } from "../src/data.ts"
import { spec, tier, tilesets } from "../src/pick/spec.ts"
import { catalog } from "../src/split/catalog.ts"

const started = performance.now()
const log = (...xs: Array<unknown>) => console.log(`${((performance.now() - started) / 1000).toFixed(1)}s`, ...xs)
const mean = (xs: Array<number>) => xs.reduce((s, x) => s + x, 0) / Math.max(1, xs.length)
const service = TileService.local(catalog)

const rows: Array<Record<string, number>> = []
for (const n of [50_000, 500_000]) {
  const t0 = performance.now()
  const tiler = catalog(String(n))
  tiler.warm(tier)
  log(`${n.toLocaleString()} stops: generated and indexed in ${(performance.now() - t0).toFixed(0)} ms`)
  for (const level of [12, 12.5, 14, 14.5]) {
    const z = Math.floor(level)
    const c = PickTile.locate(String(n), tier, center[0], center[1], level).request
    const tiles = [-1, 0, 1].flatMap((dx) => [-1, 0, 1].map((dy) => ({ ...c, x: c.x + dx, y: c.y + dy })))
    const cut: Array<number> = [], mvt: Array<number> = [], pick: Array<number> = [], raw: Array<number> = [], gz: Array<number> = []
    const features: Array<number> = [], truncated: Array<number> = [], palette: Array<number> = []
    for (const r of tiles) {
      const vt = Object.keys(tilesets).map((source) => tiler.getTile({ source, tier, z, x: r.x, y: r.y }))
      cut.push(vt.reduce((s, t) => s + t.ms, 0))
      mvt.push(vt.reduce((s, t) => s + t.bytes.byteLength, 0))
      // median of 3, so a GC pause doesn't decide the row
      const runs: Array<PickTile.Made> = []
      for (let i = 0; i < 3; i++) runs.push(await Effect.runPromise(PickTile.make(spec, { tilesets }, r).pipe(Effect.provide(service))))
      const made = runs.sort((a, b) => a.ms - b.ms)[1]!
      pick.push(made.ms - cut[cut.length - 1]!)
      raw.push(made.rawBytes)
      gz.push(made.bytes.byteLength)
      features.push(made.features)
      truncated.push(made.truncated)
      palette.push(Raster.unpack(await Raster.gunzip(made.bytes)).raster.stacks.length)
    }
    const row = {
      stops: n, z, level, tiles: tiles.length,
      features: +mean(features).toFixed(0),
      cutMs: +mean(cut).toFixed(2),
      pickMs: +mean(pick).toFixed(2),
      mvtBytes: Math.round(mean(mvt)),
      rawBytes: Math.round(mean(raw)),
      gzipBytes: Math.round(mean(gz)),
      gzipMaxBytes: Math.max(...gz),
      palette: +mean(palette).toFixed(0),
      truncatedPx: +mean(truncated).toFixed(0)
    }
    rows.push(row)
    log(row)
  }
}

writeFileSync(new URL("../src/generated/bench-pick-tiles.json", import.meta.url), JSON.stringify({
  generatedAt: new Date().toISOString(),
  env: { node: process.version, cpu: cpus()[0]?.model ?? "?" },
  rows
}, null, 2))
console.table(rows)
