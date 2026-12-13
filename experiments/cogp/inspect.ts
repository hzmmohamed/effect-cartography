/**
 * Print a COGP file's layout: levels (row-group prefixes and resolutions),
 * row groups (rows, bbox), and bytes per column, with which columns carry
 * row-group statistics and page indexes.
 *
 *   node experiments/cogp/inspect.ts <file.cogp.parquet | https://…>
 */
import { CogpReader } from "@cogp/reader"
import { readFileSync } from "node:fs"

export const openLocal = (path: string) => {
  const buf = readFileSync(path)
  const file = {
    byteLength: buf.byteLength,
    slice: (start: number, end?: number) => buf.buffer.slice(buf.byteOffset + start, buf.byteOffset + (end ?? buf.byteLength))
  }
  return CogpReader.fromAsyncBuffer(file, path)
}

/** z of a Web Mercator 512-px pyramid whose pixel is `resolution` degrees wide at the equator (cogp's default levels). */
export const zoomOfResolution = (deg: number) => Math.log2(360 / (512 * deg))

export const layout = (reader: CogpReader) => {
  const md = reader.metadata as any
  const columns = new Map<string, { bytes: number; stats: boolean; pageIndex: boolean }>()
  for (const rg of md.row_groups) {
    for (const c of rg.columns) {
      const path = c.meta_data.path_in_schema.join(".")
      const e = columns.get(path) ?? { bytes: 0, stats: false, pageIndex: false }
      e.bytes += Number(c.meta_data.total_compressed_size)
      e.stats ||= c.meta_data.statistics?.min_value !== undefined || c.meta_data.statistics?.min !== undefined
      e.pageIndex ||= !!c.column_index_offset
      columns.set(path, e)
    }
  }
  return {
    bytes: reader.byteLength,
    levels: reader.levels.map((l, i) => ({
      level: i,
      rowGroupEnd: l.row_group_end,
      resolution: l.resolution,
      zoom: +zoomOfResolution(l.resolution).toFixed(2),
      rows: md.row_groups.slice(0, l.row_group_end + 1).reduce((n: number, rg: any) => n + Number(rg.num_rows), 0)
    })),
    rowGroups: md.row_groups.map((rg: any, i: number) => ({ rg: i, rows: Number(rg.num_rows), bbox: reader.rowGroupEnvelope(i) })),
    columns: [...columns].map(([path, e]) => ({ path, ...e }))
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = process.argv[2]
  if (!arg) throw new Error("usage: inspect.ts <file>")
  const reader = arg.startsWith("http") ? await CogpReader.open(arg) : await openLocal(arg)
  const l = layout(reader)
  console.log(`${arg}: ${l.bytes} bytes, ${l.rowGroups.length} row groups, ${l.levels.length} levels`)
  console.table(l.levels)
  console.table(l.columns)
  if (l.rowGroups.length <= 40) console.table(l.rowGroups.map((r: any) => ({ ...r, bbox: r.bbox && Object.values(r.bbox).map((v: any) => v.toFixed(3)).join(",") })))
  console.log("geo.lod:", JSON.stringify(reader.geo.lod).slice(0, 600))
}
