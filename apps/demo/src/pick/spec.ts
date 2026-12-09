// What to pick, shared by the page, the pick worker (./worker.ts) and the dev server (./server.ts).
// Built from the style the map draws: pre-styled tiles, so the client half of the split style,
// whose radius reads the baked `__p_stop-dots_circle-radius` field.
import { Spec } from "@stagemap/pick"
import { onServer } from "../split/style.ts"

/** Top of the style last: clusters over stops over route lines. */
export const pickLayers = ["route-lines", "stop-dots", "cluster-dots"] as const
export const tier = "prestyled" as const

export const spec = Spec.make(onServer.client, { layers: pickLayers })

/** Which tileset carries which source: the same table the map's `Vector.vectorize` uses. */
export const tilesets = { stops: ["stops", "stop-clusters"], routes: ["routes"] }

/** Sent to the pick worker when it starts: plain data. */
export interface WorkerInit {
  readonly dataset: string
  /** `local`: the worker cuts the vector tiles and rasterizes them itself. `http`: it fetches pick tiles the server made. */
  readonly source: "local" | "http"
}
