/**
 * The server placement, page side: `fetch` with the Effect's AbortSignal, so
 * interrupting a tile request aborts the HTTP request. The server side is
 * `Server.handler`, running the same `Tiler`.
 */
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { type Tile, TileError, type TileRequest, TileService } from "./TileService.ts"

/** `/tiles/stops/12/2411/1714.pbf?tier=prestyled&dataset=10000` */
export const path = (base: string, r: TileRequest): string =>
  `${base}/${encodeURIComponent(r.source)}/${r.z}/${r.x}/${r.y}.pbf?tier=${r.tier}&dataset=${encodeURIComponent(r.dataset)}`

export const layer = (base: string, fetchImpl: typeof fetch = (...a) => fetch(...a)): Layer.Layer<TileService> =>
  Layer.succeed(TileService)({
    getTile: (request: TileRequest) =>
      Effect.tryPromise({
        try: async (signal): Promise<Tile> => {
          const res = await fetchImpl(path(base, request), { signal })
          if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
          return {
            bytes: new Uint8Array(await res.arrayBuffer()),
            layers: JSON.parse(res.headers.get("x-tile-layers") ?? "{}") as Record<string, number>,
            ms: Number(res.headers.get("x-tile-ms") ?? NaN)
          }
        },
        catch: (e) => new TileError({ request, reason: e instanceof Error ? e.message : String(e) })
      })
  })
