/**
 * Tools for making COGP files (Cloud-Optimized GeoParquet, github.com/Kanahiro/cloud-optimized-geoparquet):
 *
 * - `cogpBinary()`: the `cogp` CLI. `$COGP`, else `cogp` on PATH, else the pinned
 *   release binary, downloaded once into node_modules/.cache/cogp and checked
 *   against its SHA-256.
 * - `writeGeoParquet()`: a GeoParquet 1.1 file (WKB geometry, `geo` metadata) from
 *   features, with hyparquet-writer. `cogp convert` takes it from there.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { arch, platform } from "node:os"
import { geojsonToWkb, parquetWriteBuffer } from "hyparquet-writer"

export const COGP_VERSION = "2.2.2"

/** Release assets we know the hash of (`sha256sum`, checked 2026-12-13). Others need $COGP or `cargo install cogp`. */
const releases: Record<string, { readonly asset: string; readonly sha256: string }> = {
  "linux-x64": {
    asset: `cogp-v${COGP_VERSION}-x86_64-unknown-linux-gnu`,
    sha256: "66d6b3562d1797ed71bdbbbdfd0db78d0fa7722e1682095f363e7a5326f19a53"
  }
}

const works = (bin: string) => {
  try {
    return execFileSync(bin, ["--version"], { encoding: "utf8" }).trim()
  } catch {
    return undefined
  }
}

/** Path of a working `cogp` binary, or throws with what to do. */
export const cogpBinary = async (): Promise<string> => {
  if (process.env.COGP) {
    if (!works(process.env.COGP)) throw new Error(`$COGP=${process.env.COGP} does not run`)
    return process.env.COGP
  }
  if (works("cogp")) return "cogp"
  const release = releases[`${platform()}-${arch()}`]
  if (!release) throw new Error(`no pinned cogp binary for ${platform()}-${arch()}: set $COGP (cargo install cogp@${COGP_VERSION})`)
  const dir = new URL("../node_modules/.cache/cogp/", import.meta.url)
  const bin = new URL(release.asset, dir)
  if (!existsSync(bin)) {
    mkdirSync(dir, { recursive: true })
    const url = `https://github.com/Kanahiro/cloud-optimized-geoparquet/releases/download/cogp-rs-v${COGP_VERSION}/${release.asset}`
    console.log(`[cogp] downloading ${url}`)
    const res = await fetch(url)
    if (!res.ok) throw new Error(`cogp download failed: HTTP ${res.status}`)
    const bytes = new Uint8Array(await res.arrayBuffer())
    const sum = createHash("sha256").update(bytes).digest("hex")
    if (sum !== release.sha256) throw new Error(`cogp download: SHA-256 ${sum}, expected ${release.sha256}`)
    writeFileSync(bin, bytes)
    chmodSync(bin, 0o755)
  }
  const path = bin.pathname
  if (!works(path)) throw new Error(`${path} does not run on this machine: set $COGP`)
  return path
}

export const sha256 = (file: string | URL) => createHash("sha256").update(readFileSync(file)).digest("hex")

export interface GeoFeature {
  readonly geometry: GeoJSON.Geometry
  readonly properties: Readonly<Record<string, unknown>>
}

export type ColumnType = "STRING" | "DOUBLE" | "INT32" | "BOOLEAN"

/** A column's Parquet type from its values: integers in int32 range → INT32, other numbers → DOUBLE. */
const typeOf = (values: ReadonlyArray<unknown>): ColumnType => {
  const v = values.find((x) => x !== null && x !== undefined)
  if (typeof v === "boolean") return "BOOLEAN"
  if (typeof v === "number") {
    return values.every((x) => x === null || x === undefined || (Number.isInteger(x) && Math.abs(x as number) < 2 ** 31)) ? "INT32" : "DOUBLE"
  }
  return "STRING"
}

/**
 * Features → GeoParquet 1.1 (CRS84, WKB in `geometry`), one row group, uncompressed
 * (cogp re-encodes everything). Columns come from the first feature's keys, in order.
 */
export const writeGeoParquet = (file: string | URL, features: ReadonlyArray<GeoFeature>) => {
  if (features.length === 0) throw new Error("writeGeoParquet: no features")
  const names = Object.keys(features[0]!.properties)
  const types = new Set(features.map((f) => f.geometry.type))
  const columnData = [
    ...names.map((name) => {
      const data = features.map((f) => f.properties[name] ?? null)
      return { name, data, type: typeOf(data) }
    }),
    { name: "geometry", data: features.map((f) => geojsonToWkb(f.geometry as never)), type: "BYTE_ARRAY" as const }
  ]
  const geo = {
    version: "1.1.0",
    primary_column: "geometry",
    columns: { geometry: { encoding: "WKB", geometry_types: [...types] } }
  }
  const buffer = parquetWriteBuffer({
    columnData: columnData as never,
    codec: "UNCOMPRESSED",
    rowGroupSize: features.length,
    kvMetadata: [{ key: "geo", value: JSON.stringify(geo) }]
  })
  writeFileSync(file, new Uint8Array(buffer))
}

/** `cogp convert in out [args]`, then `cogp validate out`. Returns the CLI's output. */
export const convert = (bin: string, input: string, output: string, args: ReadonlyArray<string> = []) => {
  const log = execFileSync(bin, ["convert", input, output, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  const validate = execFileSync(bin, ["validate", output], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  return { log, validate }
}
