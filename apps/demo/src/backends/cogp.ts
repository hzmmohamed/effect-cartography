// The Backends page's COGP option: where the files are, the style version their
// baked columns belong to, and the options that wire the backend to the style (the
// compiler picks columns, filter and level of detail per tile). The backend itself
// is ./cogp-backend.ts, loaded on first use. Files: scripts/gen-cogp.ts.
import type { TileService } from "@stagemap/tiles"
import type { Cogp, CogpAccess } from "@stagemap/tiles/cogp"
import { plans } from "../split/catalog.ts"
import { clusters, onServer, style } from "../split/style.ts"
import { version } from "./assets.ts"

/** Baked columns are named `<property>__<tag>`: one style version's columns, side by side with any other's. */
export const cogpTag = version.slice(0, 8)

const base = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/"

export const cogpUrl = (r: { readonly dataset: string; readonly source: string }) => `${base}backends/${r.source}-${r.dataset}.cogp.parquet`
export const cogpManifestUrl = `${base}backends/cogp-manifest.json`

export interface CogpManifest {
  readonly version: string
  readonly tag: string
  /** The cogp CLI version that converted the files. */
  readonly cogp: string
  readonly generatedAt: string
  readonly ms: number
  readonly files: ReadonlyArray<{ readonly file: string; readonly bytes: number; readonly features: number }>
}

/** Every read, for the page's readout and the benchmark. */
export const reads: Array<Cogp.ReadStats> = []

export const accessOptions = (o: { readonly lod?: CogpAccess.Lod; readonly project?: boolean } = {}): CogpAccess.Options => ({
  styles: { raw: style, derived: style, prestyled: onServer.client } satisfies Record<TileService.Tier, unknown>,
  plans,
  clusters: [clusters.spec],
  baked: { tag: cogpTag },
  ...o
})
