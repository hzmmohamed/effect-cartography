// A loopback HTTP server for backend tests: static files with Range support, plus mounted handlers.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

export interface Served {
  readonly base: string
  /** Requests seen, as `METHOD path range`. */
  readonly log: Array<string>
  close(): Promise<void>
}

type Handler = (req: IncomingMessage, res: ServerResponse, next: () => void) => void

export const serve = async (files: Readonly<Record<string, Uint8Array>>, mounts: Readonly<Record<string, Handler>> = {}): Promise<Served> => {
  const log: Array<string> = []
  const server = createServer((req, res) => {
    const url = req.url ?? "/"
    log.push(`${req.method} ${url} ${req.headers.range ?? ""}`.trim())
    const file = files[url.split("?")[0]!]
    if (file) {
      const m = /^bytes=(\d+)-(\d+)?$/.exec(req.headers.range ?? "")
      if (!m) {
        res.statusCode = 200
        res.setHeader("content-length", String(file.byteLength))
        return void res.end(file)
      }
      const start = +m[1]!
      const end = Math.min(file.byteLength - 1, m[2] ? +m[2] : file.byteLength - 1)
      if (start >= file.byteLength) {
        res.statusCode = 416
        res.setHeader("content-range", `bytes */${file.byteLength}`)
        return void res.end()
      }
      res.statusCode = 206
      res.setHeader("content-range", `bytes ${start}-${end}/${file.byteLength}`)
      res.setHeader("content-length", String(end - start + 1))
      return void res.end(file.subarray(start, end + 1))
    }
    for (const [prefix, handler] of Object.entries(mounts)) {
      if (url.startsWith(prefix + "/")) {
        req.url = url.slice(prefix.length)
        return handler(req, res, () => {
          res.statusCode = 404
          res.end()
        })
      }
    }
    res.statusCode = 404
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    log,
    close: () => new Promise<void>((r) => server.close(() => r()))
  }
}
