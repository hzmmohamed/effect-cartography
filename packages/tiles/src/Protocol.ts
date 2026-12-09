/**
 * The bridge to MapLibre: a custom protocol (`stagemap://…`) whose loader runs
 * a `TileService` Effect. MapLibre aborts the requests of tiles it no longer
 * needs; the AbortSignal interrupts the Effect, and the placement's Layer turns
 * that into its own cancel.
 *
 * For the `raw` tier the tile has no derived fields, so the bridge computes
 * them here, on the main thread, by decoding the tile, adding the fields and
 * encoding it again. That is the cost the other tiers move away.
 */
import { VectorTile } from "@mapbox/vector-tile"
import { fromVectorTileJs, type VectorTileLayerLike } from "@maplibre/vt-pbf"
import type * as Effect from "effect/Effect"
import { PbfReader } from "pbf"
import { getTile, parseUrl, type Tile, type TileRequest, type TileService } from "./TileService.ts"

export interface TileEvent {
  readonly request: TileRequest
  /** Request to tile handed to MapLibre, including transport and client-side work. */
  readonly ms: number
  /** Time the tile maker spent (as it reported it). */
  readonly madeMs: number
  /** Client-side derivation time (raw tier). */
  readonly clientMs: number
  readonly bytes: number
  readonly layers: Readonly<Record<string, number>>
  readonly outcome: "ok" | "aborted" | "failed"
  readonly error?: string
}

export interface ClientDerivation {
  readonly property: string
  readonly fn: (properties: any) => unknown
}

export interface Options {
  /** Default `"stagemap"`. */
  readonly scheme?: string
  /** Run a tile Effect with the current placement, interrupting it when `signal` aborts. */
  readonly run: <A, E>(effect: Effect.Effect<A, E, TileService>, signal: AbortSignal) => Promise<A>
  readonly onTile?: (event: TileEvent) => void
  /** Raw tier: derivations to compute on the client, per tile layer. */
  readonly clientDerivations?: (request: TileRequest) => Readonly<Record<string, ReadonlyArray<ClientDerivation>>>
}

/** The part of the `maplibregl` namespace this uses. */
export interface MapLibre {
  addProtocol(
    name: string,
    load: (params: { readonly url: string }, abort: AbortController) => Promise<{ data: ArrayBuffer }>
  ): void
  removeProtocol(name: string): void
}

/** Decode a tile, add fields computed from each feature's properties, encode it again. */
export const deriveOnClient = (
  bytes: Uint8Array,
  derivations: Readonly<Record<string, ReadonlyArray<ClientDerivation>>>
): Uint8Array => {
  const tile = new VectorTile(new PbfReader(bytes))
  const layers: Record<string, VectorTileLayerLike> = {}
  for (const [name, layer] of Object.entries(tile.layers)) {
    const ds = derivations[name]
    layers[name] = !ds?.length ? layer : {
      version: layer.version,
      name,
      extent: layer.extent,
      length: layer.length,
      feature: (i) => {
        const f = layer.feature(i)
        const properties = { ...f.properties }
        for (const d of ds) {
          const v = d.fn(f.properties)
          if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") properties[d.property] = v
        }
        return { type: f.type, id: f.id, extent: f.extent, properties, loadGeometry: () => f.loadGeometry() }
      }
    }
  }
  return fromVectorTileJs({ layers })
}

/** Register the protocol; returns a function that unregisters it. */
export const register = (maplibre: MapLibre, options: Options): () => void => {
  const scheme = options.scheme ?? "stagemap"
  maplibre.addProtocol(scheme, async (params, abort) => {
    const request = parseUrl(params.url)
    if (!request) throw new Error(`not a tile URL: ${params.url}`)
    const t0 = performance.now()
    let tile: Tile
    try {
      tile = await options.run(getTile(request), abort.signal)
    } catch (e) {
      const aborted = abort.signal.aborted
      options.onTile?.({
        request,
        ms: performance.now() - t0,
        madeMs: 0,
        clientMs: 0,
        bytes: 0,
        layers: {},
        outcome: aborted ? "aborted" : "failed",
        error: aborted ? undefined : String(e)
      })
      throw e
    }
    let bytes = tile.bytes
    let clientMs = 0
    const derivations = request.tier === "raw" ? options.clientDerivations?.(request) : undefined
    if (derivations && Object.values(derivations).some((d) => d.length)) {
      const t1 = performance.now()
      bytes = deriveOnClient(bytes, derivations)
      clientMs = performance.now() - t1
    }
    options.onTile?.({
      request,
      ms: performance.now() - t0,
      madeMs: tile.ms,
      clientMs,
      bytes: bytes.byteLength,
      layers: tile.layers,
      outcome: "ok"
    })
    return { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer }
  })
  return () => maplibre.removeProtocol(scheme)
}
