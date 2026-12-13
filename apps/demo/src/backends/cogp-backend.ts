// The COGP backend for the Backends page, loaded on first use: it brings the
// Parquet reader (@cogp/reader with its codecs), which the other backends don't need.
import { Cogp, CogpAccess } from "@stagemap/tiles/cogp"
import { plans } from "../split/catalog.ts"
import { clusters } from "../split/style.ts"
import { version } from "./assets.ts"
import { accessOptions, cogpUrl, reads } from "./cogp.ts"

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
