// The worker placement: the same catalog, answering the page over postMessage.
import { Worker } from "@stagemap/tiles"
import { catalog } from "./catalog.ts"

Worker.serve(self as unknown as Worker.Port, catalog)
