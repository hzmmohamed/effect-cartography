// Shared by the COGP experiments: a `fetch` that serves local files with Range
// support and counts what crosses it, and the tiles a viewport needs.
import { readFileSync, statSync } from "node:fs"

export interface Wire {
  requests: number
  bytes: number
  /** Response bytes per file name. */
  readonly byFile: Map<string, number>
}

/**
 * `fetch` over files in `root`, for URLs `http://files/<name>`. GET with
 * `Range: bytes=a-b` answers 206 with just those bytes; HEAD answers the
 * length. Every response body is counted in `wire`.
 */
export const fileFetch = (root: string, wire: Wire = { requests: 0, bytes: 0, byFile: new Map() }) => {
  const cache = new Map<string, Buffer>()
  const load = (name: string) => {
    let b = cache.get(name)
    if (!b) cache.set(name, b = readFileSync(`${root}/${name}`))
    return b
  }
  const f = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
    const name = decodeURIComponent(url.pathname.slice(1))
    const method = init?.method ?? "GET"
    wire.requests++
    if (method === "HEAD") return new Response(null, { status: 200, headers: { "content-length": String(statSync(`${root}/${name}`).size) } })
    const buf = load(name)
    const range = new Headers(init?.headers).get("range")
    let body = buf, status = 200
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range)!
      const start = +m[1]!, end = m[2] ? +m[2] + 1 : buf.byteLength
      body = buf.subarray(start, end)
      status = 206
    }
    wire.bytes += body.byteLength
    wire.byFile.set(name, (wire.byFile.get(name) ?? 0) + body.byteLength)
    return new Response(new Uint8Array(body), { status, headers: { "content-length": String(body.byteLength) } })
  }
  return { fetch: f as typeof fetch, wire }
}

export const resetWire = (w: Wire) => {
  w.requests = 0
  w.bytes = 0
  w.byFile.clear()
}

/** 512-px tiles a `width`×`height` viewport centred on `center` needs at integer zoom z (MapLibre's vector source). */
export const viewportTiles = (center: readonly [number, number], z: number, width = 800, height = 500) => {
  const n = 2 ** z
  const px = ((center[0] + 180) / 360) * n * 512
  const r = (center[1] * Math.PI) / 180
  const py = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n * 512
  const out: Array<{ z: number; x: number; y: number }> = []
  for (let x = Math.floor((px - width / 2) / 512); x <= Math.floor((px + width / 2) / 512); x++) {
    for (let y = Math.floor((py - height / 2) / 512); y <= Math.floor((py + height / 2) / 512); y++) out.push({ z, x, y })
  }
  return out
}

export const kb = (b: number) => +(b / 1024).toFixed(1)
export const ms = (x: number) => +x.toFixed(1)
export const median = (xs: ReadonlyArray<number>) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0
