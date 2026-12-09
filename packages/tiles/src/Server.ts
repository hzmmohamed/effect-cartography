/**
 * The server placement, server side: a connect-style handler (Node `http`,
 * Vite's dev server, Express) that answers `/<source>/<z>/<x>/<y>.pbf?tier=…&dataset=…`
 * with the `local` TileService. A client that hangs up before its tile is cut
 * interrupts the request's Effect, so queued work for a pan that moved on is
 * skipped. Typed structurally, so it needs no Node types.
 */
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { type Catalog, getTile, local, parseUrl } from "./TileService.ts"

export interface Request {
  readonly url?: string | undefined
  readonly method?: string | undefined
}

export interface Response {
  statusCode: number
  readonly writableEnded?: boolean
  setHeader(name: string, value: string): unknown
  end(body?: Uint8Array | string): unknown
  on(event: "close", listener: () => void): unknown
}

export const handler = (catalog: Catalog) => (req: Request, res: Response, next?: (err?: unknown) => void): void => {
  const request = parseUrl(req.url ?? "")
  if (!request || (req.method && req.method !== "GET")) {
    if (next) return next()
    res.statusCode = 404
    res.end("not a tile URL: /<source>/<z>/<x>/<y>.pbf?tier=raw|derived|prestyled&dataset=…")
    return
  }
  const abort = new AbortController()
  res.on("close", () => {
    if (!res.writableEnded) abort.abort()
  })
  const service = local(catalog)
  // yield first, so a request whose client already left is never cut
  const program = Effect.andThen(Effect.yieldNow, getTile(request)).pipe(Effect.provide(service))
  void Effect.runPromiseExit(program, { signal: abort.signal }).then((exit) => {
    if (res.writableEnded || abort.signal.aborted) return
    if (Exit.isSuccess(exit)) {
      const tile = exit.value
      res.statusCode = 200
      res.setHeader("content-type", "application/x-protobuf")
      res.setHeader("cache-control", "no-store")
      res.setHeader("x-tile-ms", tile.ms.toFixed(3))
      res.setHeader("x-tile-layers", JSON.stringify(tile.layers))
      res.end(tile.bytes)
    } else {
      res.statusCode = 500
      res.end(String(exit.cause))
    }
  })
}
