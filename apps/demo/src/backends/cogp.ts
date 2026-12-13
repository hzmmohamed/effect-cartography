// The Backends page's COGP option: where the files are, the style version their
// baked columns belong to, and the backend wired to the style (the compiler picks
// columns, filter and level of detail per tile). Files: scripts/gen-cogp.ts.
import { Cogp, CogpAccess, type TileService } from "@stagemap/tiles"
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

/** A COGP file of raw fields and this style version's baked columns, read as the style asks. */
export const cogp = (o: { readonly lod?: CogpAccess.Lod; readonly project?: boolean } = {}) =>
  Cogp.make({
    name: "COGP",
    url: cogpUrl,
    plans: CogpAccess.bakedPlans(plans, [clusters.spec]),
    clusters: [clusters.spec],
    version,
    access: CogpAccess.fromStyle(accessOptions(o)),
    onRead: (s) => {
      reads.push(s)
      if (reads.length > 5000) reads.splice(0, reads.length - 5000)
    }
  })
