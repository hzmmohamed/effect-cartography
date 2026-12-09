/** Node-side loading of the fetched PocketJS package, and a PNG writer for screenshots. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { pathToFileURL } from "node:url"
import { deflateSync } from "node:zlib"
import { ensure } from "../fetch.ts"
import type { Modules } from "./core.ts"

export const load = async (): Promise<Modules> => {
  const pkg = pathToFileURL(await ensure())
  // Computed specifiers: the package is not there at type-check time.
  const ops = await import(new URL("platforms/web/wasm-ops.js", pkg).href)
  const spec = await import(new URL("contracts/spec/spec.ts", pkg).href)
  return {
    wasm: readFileSync(new URL("platforms/web/pocketjs.wasm", pkg)),
    spec,
    createWasmUiSync: ops.createWasmUiSync
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc = (bytes: Uint8Array) => {
  let c = 0xffffffff
  for (const b of bytes) c = crcTable[(c ^ b) & 255]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export const png = (rgba: Uint8Array, width: number, height: number): Uint8Array => {
  const raw = new Uint8Array(height * (1 + width * 4))
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (1 + width * 4) + 1)
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length)
    const dv = new DataView(out.buffer)
    dv.setUint32(0, data.length)
    out.set(new TextEncoder().encode(type), 4)
    out.set(data, 8)
    dv.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)))
    return out
  }
  const header = new Uint8Array(13)
  const dv = new DataView(header.buffer)
  dv.setUint32(0, width)
  dv.setUint32(4, height)
  header.set([8, 6, 0, 0, 0], 8)
  return Buffer.concat([
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array())
  ])
}

export const writePng = (path: string, rgba: Uint8Array, width: number, height: number): void => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, png(rgba, width, height))
}

export const log = (...xs: Array<unknown>) => process.stdout.write(`${xs.join(" ")}\n`)
