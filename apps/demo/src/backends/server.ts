// The "remote" XYZ server, mounted on Vite's dev server under /xyz (see vite.config.ts):
// raw tiles and TileJSON from the same catalog as /tiles, as a third-party server would send them.
import { Xyz } from "@stagemap/tiles"
import { center, generate } from "../data.ts"
import { catalog } from "../split/catalog.ts"

const networks = new Map<string, ReturnType<typeof generate>>()
const network = (dataset: string) => {
  let n = networks.get(dataset)
  if (!n) networks.set(dataset, n = generate(Number(dataset)))
  return n
}

export const handle = Xyz.serve({
  catalog,
  sample: (dataset, source) => (source === "routes" ? network(dataset).routes : network(dataset).stops),
  bounds: [center[0] - 0.2, center[1] - 0.15, center[0] + 0.2, center[1] + 0.15]
})
