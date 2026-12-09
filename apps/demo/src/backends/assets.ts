// What the Backends page serves itself, offline: where each storage keeps a
// dataset's tilesets, and the style version the pre-styled archives are baked for.
// Imported by the page, the build step (scripts/gen-backends.ts) and the dev server.
import { Backend } from "@stagemap/tiles"
import { plans } from "../split/catalog.ts"

export const datasets = [10_000, 50_000] as const
export const tilesets = ["stops", "routes"] as const

/**
 * The Split plans' hash. Tiles cut with these plans (by any backend) share
 * cache entries; a pre-styled archive baked with other plans is refused.
 */
export const version = Backend.planVersion(plans)

/** The site's base path ("/" in dev, "/<repo>/" on GitHub Pages); "/" when imported from Node scripts. */
const base = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/"

/** Static files: written to public/backends/ by scripts/gen-backends.ts, served as-is (range requests). */
export const pmtilesUrl = (r: { readonly dataset: string; readonly source: string }) => `${base}backends/${r.source}-${r.dataset}.prestyled.pmtiles`
export const fgbUrl = (r: { readonly dataset: string; readonly source: string }) => `${base}backends/${r.source}-${r.dataset}.fgb`
export const manifestUrl = `${base}backends/manifest.json`

/** The local XYZ server (vite.config.ts → ./server.ts): TileJSON per dataset and tileset. */
export const tilejsonUrl = (r: { readonly dataset: string; readonly source: string }) => `/xyz/${r.dataset}/${r.source}.json`

export interface Manifest {
  readonly version: string
  readonly generatedAt: string
  readonly ms: number
  readonly files: ReadonlyArray<{ readonly file: string; readonly bytes: number; readonly tiles?: number; readonly features?: number }>
}
