/**
 * Q5: COGP columns into the GPU target's columns, against today's build from
 * GeoJSON rows. The stop layer (`stop-dots`) lowered by the gpu target; 200,000
 * stops (and 50,000). Node, single thread; medians of 7 runs after 2 warm-ups.
 *
 * Paths:
 * - rows → `Gpu.Columns.build` (today: `setDataUnchecked` with GeoJSON-like rows);
 * - COGP batch → `toGeoJSON` → `Gpu.Columns.build` (the obvious adapter);
 * - COGP batch → `CogpGpu.columns` (vectorised over columns; `load` derived per row);
 * - the same with `load` stored in the file (`__load`): every attribute vectorised;
 * - COGP batch → `toGeoArrow` (Arrow IPC) → `apache-arrow` `tableFromIPC` (the GeoArrow route, cost only).
 *
 * Checks that the vectorised columns equal `Columns.build`'s, value for value.
 *
 *   node experiments/cogp/gpu.ts     → experiments/cogp/out/gpu.json
 */
import { toGeoArrow, toGeoJSON } from "@cogp/reader"
import { Gpu } from "@stagemap/style"
import { CogpGpu } from "@stagemap/tiles/cogp"
import { tableFromIPC } from "apache-arrow"
import { mkdirSync, writeFileSync } from "node:fs"
import { generate } from "../../apps/demo/src/data.ts"
import { stopDots } from "../../apps/demo/src/examples/staged/kit.ts"
import { openLocal } from "./inspect.ts"
import { median, ms } from "./lib.ts"

const layer = stopDots.layers.find((l) => l.id === "stop-dots")!
const plan = Gpu.Lower.lower(layer as Parameters<typeof Gpu.Lower.lower>[0])
const time = (f: () => unknown) => {
  for (let i = 0; i < 2; i++) f()
  const xs: Array<number> = []
  for (let i = 0; i < 7; i++) {
    const t0 = performance.now()
    f()
    xs.push(performance.now() - t0)
  }
  return ms(median(xs))
}

const same = (a: Gpu.Columns.Columns, b: Gpu.Columns.Columns) => {
  if (a.features !== b.features || a.count !== b.count) return `features ${a.features} vs ${b.features}`
  let worst = 0
  for (const [name, v] of a.vertex) {
    const w = b.vertex.get(name)!.data
    for (let i = 0; i < v.data.length; i++) worst = Math.max(worst, Math.abs(v.data[i]! - w[i]!))
  }
  return worst === 0 ? "identical" : `max |diff| ${worst}`
}

const rows: Array<Record<string, unknown>> = []
for (const [n, file] of [[50_000, "stops-50000.narrow.cogp.parquet"], [200_000, "stops-200000.cogp.parquet"]] as const) {
  const reader = await openLocal(new URL(`data/${file}`, import.meta.url).pathname)
  const columns = ["id", "mode", "route", "riders", "capacity", "__load", "geometry"]
  // decoding the file (from memory: no network), whole and by part; medians of 3 after a warm-up
  const timeRead = async (cols: Array<string>) => {
    await reader.read({ columns: cols })
    const xs: Array<number> = []
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now()
      await reader.read({ columns: cols })
      xs.push(performance.now() - t0)
    }
    return ms(median(xs))
  }
  const decodeMs = await timeRead(columns)
  const geometryMs = await timeRead(["geometry"])
  const numbersMs = await timeRead(["riders", "capacity", "__load"])
  const stringsMs = await timeRead(["id", "mode", "route"])
  const batch = await reader.read({ columns })

  const geojson = generate(n).stops as unknown as ReadonlyArray<Gpu.Columns.Row>
  const fromCogpRows = (toGeoJSON(batch).features as unknown as ReadonlyArray<Gpu.Columns.Row>)
  const dict = () => new Gpu.Encode.Dictionary(plan.dictionary)

  const today = time(() => Gpu.Columns.build(plan, dict(), geojson))
  const viaGeoJSON = time(() => Gpu.Columns.build(plan, dict(), toGeoJSON(batch).features as unknown as ReadonlyArray<Gpu.Columns.Row>))
  const toGeoJSONOnly = time(() => toGeoJSON(batch))
  const vectorPerRowLoad = time(() => CogpGpu.columns(plan, dict(), batch))
  const vectorStored = time(() => CogpGpu.columns(plan, dict(), batch, { stored: { load: "__load" } }))
  const vectorStoredRows = time(() => CogpGpu.columns(plan, dict(), batch, { stored: { load: "__load" }, rows: true }))
  const geoArrow = time(() => tableFromIPC(new Uint8Array(toGeoArrow(batch))))
  const ipcBytes = toGeoArrow(batch).byteLength

  const reference = Gpu.Columns.build(plan, dict(), fromCogpRows)
  const vec = CogpGpu.columns(plan, dict(), batch, { stored: { load: "__load" } })
  const perRow = CogpGpu.columns(plan, dict(), batch)
  const uploaded = [...reference.vertex.values()].reduce((s, v) => s + v.data.byteLength, 0)
  rows.push({
    stops: n, "decode all": decodeMs, "decode geometry": geometryMs, "decode 3 numbers": numbersMs, "decode 3 strings": stringsMs,
    "rows → build (today)": today,
    "batch → toGeoJSON → build": viaGeoJSON,
    "  of which toGeoJSON": toGeoJSONOnly,
    "batch → CogpGpu (load per row)": vectorPerRowLoad,
    "batch → CogpGpu (load stored)": vectorStored,
    "  + rows for picking": vectorStoredRows,
    "batch → toGeoArrow → tableFromIPC": geoArrow,
    ipcKB: Math.round(ipcBytes / 1024),
    uploadKB: Math.round(uploaded / 1024),
    check: `${same(reference, vec.columns)} (stored); ${same(reference, perRow.columns)} (per row)`,
    perRow: perRow.stats.perRow.join("; ")
  })
  console.log(JSON.stringify(rows.at(-1)))
}
console.table(rows)
mkdirSync(new URL("out/", import.meta.url), { recursive: true })
writeFileSync(new URL("out/gpu.json", import.meta.url), JSON.stringify({ generatedAt: new Date().toISOString(), layer: "stop-dots", attributes: plan.attributes.map((a) => a.label), rows }, null, 2))
