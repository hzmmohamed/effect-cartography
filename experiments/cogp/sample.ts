/**
 * Q8: one public COGP sample, read with a stagemap style. Opens the file over
 * HTTP (footer only), prints its typed Source (CogpSchema.codegen), then reads
 * one 800×500 viewport at two zooms through `Cogp.make`, driven by a small
 * style on that Source, and reports bytes, requests and time.
 *
 *   node experiments/cogp/sample.ts [pois|segments] [lng,lat]   → experiments/cogp/out/sample-<name>.json
 *
 * Network: the footer plus the viewport's ranges (a few MB at most); the files
 * themselves are 2–5 GB.
 */
import { CogpReader } from "@cogp/reader"
import { Expr, Layer, Source, Style } from "@stagemap/style"
import { Cogp, CogpAccess, CogpSchema } from "@stagemap/tiles/cogp"
import * as Effect from "effect/Effect"
import { mkdirSync, writeFileSync } from "node:fs"
import { kb, ms, viewportTiles } from "./lib.ts"

const name = process.argv[2] ?? "pois"
const url = `https://cogp-demo.spatialty.io/v2.2.2/${name}.cogp.parquet`
const wire = { requests: 0, bytes: 0 }
const counting: typeof fetch = async (input, init) => {
  const res = await fetch(input, init)
  wire.requests++
  const buf = await res.arrayBuffer()
  wire.bytes += buf.byteLength
  return new Response(buf, { status: res.status, headers: res.headers })
}

const t0 = performance.now()
const reader = await CogpReader.open(url, { fetch: counting })
const openMs = performance.now() - t0
const footer = { ...wire }
const fields = CogpSchema.fields(reader)
console.log(`${url}: ${(reader.byteLength / 1e9).toFixed(2)} GB, ${reader.numRowGroups} row groups, ${reader.levels.length} levels; footer ${kb(footer.bytes)} KB in ${footer.requests} requests, ${ms(openMs)} ms`)
console.log(CogpSchema.codegen(reader, { id: name, from: url }))

// where to look: the given point, else the centre of the coarsest row group's envelope
const arg = process.argv[3]?.split(",").map(Number)
const env = reader.rowGroupEnvelope(0)!
const at: [number, number] = arg && arg.length === 2 ? [arg[0]!, arg[1]!] : [(env.minX + env.maxX) / 2, (env.minY + env.maxY) / 2]

// a stagemap style on the typed Source: circles (points) or lines, sized by zoom, coloured by a string field when there is one
const source = CogpSchema.source(reader, name)
const stringField = fields.find((f) => f.type === "String" && !/id$/i.test(f.name))?.name
const colour = stringField ? Expr.coalesce(Expr.toString(Expr.make({ _tag: "Get", source: name, field: stringField })), "?") : Expr.lit("?")
const styled = Style.make(
  CogpSchema.geometryOf(reader) === "Point"
    ? Layer.circle("features", source, () => ({ radius: Expr.interpolate(Expr.zoom, [[10, 1], [16, 4]]), color: Expr.when(Expr.eq(colour, "?"), "#888", "#c33") }))
    : Layer.line("features", source, () => ({ width: Expr.interpolate(Expr.zoom, [[10, 0.5], [16, 3]]), color: Expr.when(Expr.eq(colour, "?"), "#888", "#36c") }))
)
const access = CogpAccess.plan({ styles: { raw: styled, derived: styled, prestyled: styled }, plans: { derived: { version: 1, placement: "client", sources: {} }, prestyled: { version: 1, placement: "server", sources: {} } } }, { source: name, z: 14, tier: "raw" })
console.log(`style reads: ${access.columns?.join(", ")} (of ${fields.length} attribute columns)`)

const rows: Array<Record<string, unknown>> = []
for (const lod of ["tile", "complete"] as const) {
  for (const z of [12, 15]) {
    // complete reads at z12 can be large on a 2–5 GB file: skip them
    if (lod === "complete" && z < 15) continue
    const reads: Array<Cogp.ReadStats> = []
    const backend = Cogp.make({
      url: () => url, fetch: counting, version: "sample", maxZoom: 16,
      plans: { derived: { version: 1, placement: "client", sources: {} }, prestyled: { version: 1, placement: "server", sources: {} } },
      access: CogpAccess.fromStyle({ styles: { raw: styled, derived: styled, prestyled: styled }, plans: { derived: { version: 1, placement: "client", sources: {} }, prestyled: { version: 1, placement: "server", sources: {} } }, lod }),
      onRead: (s) => reads.push(s)
    })
    const before = { ...wire }
    const t1 = performance.now()
    const tiles = await Promise.all(viewportTiles(at, z).map((t) => Effect.runPromise(backend.getTile({ ...t, source: name, dataset: name, tier: "raw" }))))
    rows.push({
      z, lod, tiles: tiles.length, kB: kb(wire.bytes - before.bytes), requests: wire.requests - before.requests, wallMs: ms(performance.now() - t1),
      rows: reads.reduce((n, r) => n + r.rows, 0), level: [...new Set(reads.map((r) => `${r.level + 1}/${r.levels}`))].join(","),
      tileKB: kb(tiles.reduce((n, t) => n + t.bytes.byteLength, 0))
    })
    console.log(JSON.stringify(rows.at(-1)))
  }
}
// the same viewport, every column (what a reader without the style reads)
{
  const before = { ...wire }
  const t1 = performance.now()
  const all = Cogp.make({
    url: () => url, fetch: counting, version: "sample", maxZoom: 16,
    plans: { derived: { version: 1, placement: "client", sources: {} }, prestyled: { version: 1, placement: "server", sources: {} } },
    access: (_r, info) => ({ maxLevel: info.levelFor(15) })
  })
  await Promise.all(viewportTiles(at, 15).map((t) => Effect.runPromise(all.getTile({ ...t, source: name, dataset: name, tier: "raw" }))))
  rows.push({ z: 15, lod: "tile", columns: "all", kB: kb(wire.bytes - before.bytes), requests: wire.requests - before.requests, wallMs: ms(performance.now() - t1) })
  console.log(JSON.stringify(rows.at(-1)))
}
console.table(rows)
mkdirSync(new URL("out/", import.meta.url), { recursive: true })
writeFileSync(new URL(`out/sample-${name}.json`, import.meta.url), JSON.stringify({
  generatedAt: new Date().toISOString(), url, bytes: reader.byteLength, rowGroups: reader.numRowGroups,
  levels: reader.levels.length, footer, openMs: ms(openMs), at, fields, styleColumns: access.columns, rows, total: wire
}, null, 2))
void Source
