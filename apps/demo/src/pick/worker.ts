// The pick worker: keeps pick tiles and answers "what is at this point" for the page.
// Its tiles are either made here (from vector tiles this worker cuts with the shared
// catalog: nothing leaves the device) or fetched from the dev server, which made them.
import { PickTile, Server, Worker } from "@stagemap/pick"
import { TileService } from "@stagemap/tiles"
import { catalog } from "../split/catalog.ts"
import { spec, tier, tilesets, type WorkerInit } from "./spec.ts"

Worker.serve(self as unknown as Worker.Port, (options) => {
  const init = options as WorkerInit
  return {
    spec,
    dataset: init.dataset,
    tier,
    load: init.source === "local"
      ? PickTile.loader(spec, { tilesets }, TileService.local(catalog))
      : Server.loader("/pick")
  }
})
