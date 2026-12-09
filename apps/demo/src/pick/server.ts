// Picking on the dev server, mounted under /pick (see vite.config.ts): single picks from a
// flatbush index per tile, and pick tiles for the worker. Same catalog as /tiles.
import { Server } from "@stagemap/pick"
import { catalog } from "../split/catalog.ts"
import { spec, tilesets } from "./spec.ts"

export const handle = Server.handler({ catalog, spec, tilesets })
