// The HTTP placement: mounted on Vite's dev server under /tiles (see vite.config.ts).
import { Server } from "@stagemap/tiles"
import { catalog } from "./catalog.ts"

export const handle = Server.handler(catalog)
