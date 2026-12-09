// What the tile maker needs, shared by every placement: the main thread, the
// worker (./worker.ts) and the dev server (vite.config.ts → ./server.ts).
// Each side generates the same seeded data from the dataset key (the stop
// count), and imports the style module, which registers the named derivations.
import { Tiler, TileService } from "@stagemap/tiles"
import { generate } from "../data.ts"
import { clusters, onClient, onServer } from "./style.ts"

/** The plans as they would travel: plain JSON. */
export const plans = {
  derived: JSON.parse(JSON.stringify(onClient.plan)),
  prestyled: JSON.parse(JSON.stringify(onServer.plan))
}

export const catalog: TileService.Catalog = TileService.cached((dataset) => {
  const net = generate(Number(dataset))
  return Tiler.make({
    data: { stops: net.stops, routes: net.routes },
    plans,
    clusters: [clusters.spec],
    maxZoom: 14
  })
})
