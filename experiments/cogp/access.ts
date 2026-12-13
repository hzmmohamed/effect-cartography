/**
 * Q2–Q4 and Q6: what the style's knowledge saves when reading a COGP file.
 * Node, the Backends page's viewport (800×500 at the Cairo centre), cold reads,
 * exact byte counts through a Range-serving `fetch` (lib.ts).
 *
 * - Q2 projection: the style's columns vs every column, narrow and wide files;
 * - Q3 pushdown: typed filters lowered to row-group statistics, per row-group size;
 * - Q4 level of detail: complete vs the tile's level, and what thinning does to clusters;
 * - Q6 baked columns: one file, two style versions, each reads only its own.
 *
 * Needs experiments/cogp/gen.ts and the demo's gen:cogp output.
 *
 *   node experiments/cogp/access.ts     → experiments/cogp/out/access.json
 */
import { VectorTile } from "@mapbox/vector-tile"
import { Expr, Layer, Style } from "@stagemap/style"
import { type TileService } from "@stagemap/tiles"
import { Cogp, CogpAccess, Predicate } from "@stagemap/tiles/cogp"
import * as Effect from "effect/Effect"
import { mkdirSync, writeFileSync } from "node:fs"
import { PbfReader as Pbf } from "pbf"
import { version } from "../../apps/demo/src/backends/assets.ts"
import { accessOptions, cogpTag } from "../../apps/demo/src/backends/cogp.ts"
import { center, generate } from "../../apps/demo/src/data.ts"
import { load, selectedRoute, stops } from "../../apps/demo/src/examples/staged/model.ts"
import { plans } from "../../apps/demo/src/split/catalog.ts"
import { clusters } from "../../apps/demo/src/split/style.ts"
import { planV2, splitV2, tagV2 } from "./gen.ts"
import { fileFetch, kb, ms, viewportTiles } from "./lib.ts"

const data = new URL("data/", import.meta.url).pathname
const out: Record<string, unknown> = { generatedAt: new Date().toISOString() }

interface Run {
  readonly file: string
  readonly z: number
  readonly tier: TileService.Tier
  readonly access: (r: TileService.TileRequest, i: Cogp.Info) => Cogp.Access
  readonly plans?: typeof plans
  /** Viewport centre; default the demo's. */
  readonly at?: readonly [number, number]
}

const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7).split(",")
const runs = (q: string) => !only || only.includes(q)

/** A viewport on route R3 away from the centre, where few routes share a row group. */
const outskirts = (() => {
  const r3 = generate(50_000).stops.filter((s) => s.properties.route === "R3")
  return r3[Math.floor(r3.length * 0.1)]!.geometry.coordinates
})()

/** Read the viewport's stop tiles from `file`; bytes, requests, rows and time. */
const read = async (run: Run) => {
  const { fetch: f, wire } = fileFetch(data)
  const reads: Array<Cogp.ReadStats> = []
  const backend = Cogp.make({
    url: () => `http://files/${run.file}`, fetch: f, version,
    plans: run.plans ?? CogpAccess.bakedPlans(plans, [clusters.spec]), clusters: [clusters.spec],
    access: run.access, onRead: (s) => reads.push(s)
  })
  const requests = viewportTiles(run.at ?? center, run.z).map((t) => ({ ...t, source: "stops", dataset: "50000", tier: run.tier }))
  const t0 = performance.now()
  const tiles = await Promise.all(requests.map((r) => Effect.runPromise(backend.getTile(r))))
  const wall = performance.now() - t0
  // points the tiles represent: unclustered stops + the counts of clusters, inside each tile's extent
  let points = 0, drawn = 0
  for (const t of tiles) {
    const vt = new VectorTile(new Pbf(t.bytes))
    for (const [name, layer] of Object.entries(vt.layers)) {
      for (let i = 0; i < layer.length; i++) {
        const f = layer.feature(i)
        const { x, y } = f.loadGeometry()[0]![0]!
        if (x < 0 || y < 0 || x >= 4096 || y >= 4096) continue
        drawn++
        points += name === "stop-clusters" ? Number(f.properties.count) : 1
      }
    }
  }
  return {
    kB: kb(wire.bytes), requests: wire.requests, wallMs: ms(wall), rows: reads.reduce((n, r) => n + r.rows, 0),
    kept: reads.reduce((n, r) => n + r.kept, 0), drawn, points,
    rowGroups: `${reads.reduce((n, r) => n + r.rowGroups.skipped, 0)}/${reads.reduce((n, r) => n + r.rowGroups.candidates, 0)} skipped`,
    level: [...new Set(reads.map((r) => r.level))].join(","),
    columns: [...new Set(reads.map((r) => r.columns.filter((c) => c !== "geometry").join(" ")))].join(" | ")
  }
}

const fromStyle = (o: Partial<CogpAccess.Options>) => CogpAccess.fromStyle({ ...accessOptions({ lod: "complete" }), ...o })

// ── Q2: column projection ─────────────────────────────────────────────────────
if (runs("q2")) {
  const rows = []
  for (const file of ["stops-50000.narrow.cogp.parquet", "stops-50000.wide.cogp.parquet"]) {
    for (const z of [12, 14]) {
      for (const project of [true, false]) {
        const r = await read({ file, z, tier: "prestyled", access: fromStyle({ project }) })
        rows.push({ file: file.split(".")[1], z, projection: project ? "style" : "all", ...r })
        console.log("Q2", JSON.stringify(rows.at(-1)))
      }
    }
  }
  // columns the style asks for, per zoom (no file needed)
  const perZoom = [10, 12, 13, 14, 16].map((z) => {
    const p = CogpAccess.plan({ ...accessOptions({ lod: "complete" }) }, { source: "stops", z, tier: "prestyled" })
    const raw = CogpAccess.plan({ ...accessOptions({ lod: "complete" }), baked: undefined }, { source: "stops", z, tier: "raw" })
    return { z, prestyled: p.columns?.join(" "), raw: raw.columns?.join(" "), layers: p.layers.join(" ") }
  })
  console.table(rows)
  console.table(perZoom)
  out.projection = { rows, perZoom }
}

// ── Q3: predicate pushdown ────────────────────────────────────────────────────
if (runs("q3")) {
  const layer = (id: string, filter: Expr.Expr<boolean, "feature:stops">) => Style.make(Layer.circle(id, stops, () => ({ radius: 3, filter })))
  const cases: ReadonlyArray<{ readonly name: string; readonly style: Style.Style<string>; readonly opts?: Partial<CogpAccess.Options> }> = [
    { name: "route == R3 (state folded)", style: Style.make(Layer.circle("s", stops, (s) => ({ radius: 3, visibleWhen: Expr.any(Expr.isNull(Expr.state(selectedRoute)), Expr.eq(s.route, Expr.state(selectedRoute))) }))), opts: { state: () => ({ selectedRoute: "R3" }) } },
    { name: "route == R3, state not folded", style: Style.make(Layer.circle("s", stops, (s) => ({ radius: 3, visibleWhen: Expr.any(Expr.isNull(Expr.state(selectedRoute)), Expr.eq(s.route, Expr.state(selectedRoute))) }))) },
    { name: "mode == metro", style: layer("m", Expr.eq(stops.fields.mode, "metro")) },
    { name: "riders > 1500", style: layer("r", Expr.gt(stops.fields.riders, 1500)) },
    { name: "riders > 5000 (matches nothing)", style: layer("x", Expr.gt(stops.fields.riders, 5000)) },
    { name: "load > 1 (derived)", style: layer("l", Expr.gt(load, 1)) },
    { name: "load > 1 (stored __load)", style: layer("l", Expr.gt(load, 1)), opts: { stored: { load: "__load" } } },
    { name: "mode == metro and riders > 1500", style: layer("a", Expr.all(Expr.eq(stops.fields.mode, "metro"), Expr.gt(stops.fields.riders, 1500))) }
  ]
  const rows = []
  for (const [where, at] of [["centre", center], ["outskirts", outskirts]] as const) for (const file of ["stops-50000.narrow.cogp.parquet", "stops-50000.rg4096.cogp.parquet", "stops-50000.rg1024.cogp.parquet"]) {
    for (const c of cases) {
      for (const pushdown of [false, true]) {
        const styles = { raw: c.style, derived: c.style, prestyled: c.style }
        const access = CogpAccess.fromStyle({ styles, plans, lod: "complete", pushdown, ...c.opts })
        const r = await read({ file, z: 14, tier: "raw", access, at })
        const lowered = CogpAccess.plan({ styles, plans, ...c.opts }, { source: "stops", z: 14, tier: "raw" })
        rows.push({ where, file: file.split(".")[1], filter: c.name, pushdown, predicate: pushdown ? Predicate.format(lowered.filter) : "-", ...r })
        console.log("Q3", JSON.stringify(rows.at(-1)))
      }
    }
  }
  console.table(rows.map(({ columns: _c, ...r }) => r))
  out.pushdown = rows
}

// ── Q4: level of detail ──────────────────────────────────────────────────────
if (runs("q4")) {
  const rows = []
  // the derived tier: clusters carry count and sums (the prestyled tier drops the fields the client doesn't read)
  for (const z of [10, 11, 12, 13, 14]) {
    for (const lod of ["complete", "tile"] as const) {
      const r = await read({ file: "stops-50000.narrow.cogp.parquet", z, tier: "derived", access: fromStyle({ lod }) })
      rows.push({ z, lod, ...r })
      console.log("Q4", JSON.stringify(rows.at(-1)))
    }
  }
  console.table(rows.map(({ columns: _c, ...r }) => r))
  out.lod = rows
}

// ── Q6: baked columns per style version ──────────────────────────────────────
if (runs("q6")) {
  const rows = []
  const versions = [
    { name: "v1 (current)", tag: cogpTag, plans, client: accessOptions().styles.prestyled },
    { name: "v2", tag: tagV2, plans: { ...plans, prestyled: planV2 }, client: splitV2.client }
  ]
  for (const v of versions) {
    for (const z of [12, 14]) {
      const access = CogpAccess.fromStyle({ ...accessOptions({ lod: "complete" }), baked: { tag: v.tag }, plans: v.plans, styles: { ...accessOptions().styles, prestyled: v.client } })
      const r = await read({ file: "stops-50000.wide.cogp.parquet", z, tier: "prestyled", access, plans: CogpAccess.bakedPlans(v.plans, [clusters.spec]) })
      rows.push({ version: v.name, z, ...r })
      console.log("Q6", JSON.stringify(rows.at(-1)))
    }
  }
  console.table(rows.map(({ columns: _c, ...r }) => r))
  out.baked = rows
}

mkdirSync(new URL("out/", import.meta.url), { recursive: true })
writeFileSync(new URL("out/access.json", import.meta.url), JSON.stringify(out, null, 2))
