/**
 * Serve the TypeGPU spike to another machine (e.g. over Tailscale) and collect
 * what its real GPU measures.
 *
 *   node typegpu/serve-remote.ts [--port 5174] [--out typegpu/results-hazel.json]
 *   then open http://<this machine>:5174/typegpu/remote.html there and click Run.
 *
 * WebGPU needs a secure context: `localhost` is one, a plain-http tailnet name
 * is not. Either open the page through an SSH tunnel (`ssh -L 5174:localhost:5174 <this machine>`,
 * then http://localhost:5174/typegpu/remote.html), or start Chrome with
 * `--unsafely-treat-insecure-origin-as-secure=http://<this machine>:5174`.
 * Without one of these `navigator.gpu` is missing and the page says so.
 *
 * Results land in typegpu/results-hazel.json (one file per run, overwritten).
 */
import { writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { createServer } from "vite"
import { root } from "../lib/browser.ts"

const option = (name: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? undefined : process.argv[i + 1]
}
const port = Number(option("port") ?? 5174)
const out = option("out") ? resolve(option("out")!) : new URL("./results-hazel.json", import.meta.url).pathname

const server = await createServer({
  root,
  server: { host: "0.0.0.0", port, strictPort: true, allowedHosts: true },
  plugins: [{
    name: "collect-results",
    configureServer(s) {
      s.middlewares.use("/__results", (req, res) => {
        if (req.method !== "POST") return void res.writeHead(405).end()
        let body = ""
        req.on("data", (c) => (body += c))
        req.on("end", () => {
          const data = JSON.parse(body)
          writeFileSync(out, JSON.stringify(data, null, 2))
          process.stdout.write(`results from ${data.renderer}: ${data.rows.length} rows → ${out}\n`)
          res.writeHead(200, { "content-type": "application/json" }).end("{}")
        })
      })
    }
  }]
})
await server.listen()
const address = server.httpServer!.address()
process.stdout.write(`serving ${root} on port ${typeof address === "object" && address ? address.port : port}\n`)
