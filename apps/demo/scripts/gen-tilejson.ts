/**
 * Compile-time types for a remote vector tileset: fetch its TileJSON and write
 * one typed `Source` per vector layer (`Xyz.codegen`) to
 * src/backends/generated/remote-sources.ts.
 *
 *   pnpm --filter demo gen:tilejson                 # the local XYZ server (started in-process, offline)
 *   pnpm --filter demo gen:tilejson <tilejson-url>… # any server
 *
 * The page builds the same Schema at run time from the same TileJSON; this file
 * is what lets `tsc` check a style written against it.
 */
import { Xyz } from "@stagemap/tiles"
import * as Effect from "effect/Effect"
import { writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { handle } from "../src/backends/server.ts"

let urls = process.argv.slice(2)
let close = () => {}
if (urls.length === 0) {
  const server = createServer((req, res) => {
    req.url = (req.url ?? "").replace(/^\/xyz/, "")
    handle(req, res)
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/xyz`
  urls = [`${base}/10000/stops.json`, `${base}/10000/routes.json`]
  close = () => server.close()
}

try {
  const docs = await Effect.runPromise(Effect.forEach(urls, (u) => Xyz.fetchTileJSON(u)))
  // one file for all layers; the source comment keeps the path, not the port
  const merged: Xyz.TileJSON = { ...docs[0]!, vector_layers: docs.flatMap((d) => d.vector_layers ?? []), tilestats: { layers: docs.flatMap((d) => d.tilestats?.layers ?? []) } }
  const from = urls.map((u) => u.replace(/^http:\/\/127\.0\.0\.1:\d+/, "")).join(", ")
  const out = new URL("../src/backends/generated/remote-sources.ts", import.meta.url)
  writeFileSync(out, Xyz.codegen(merged, { from }))
  console.log(`wrote ${out.pathname} (${merged.vector_layers!.map((l) => l.id).join(", ")})`)
} finally {
  close()
}
