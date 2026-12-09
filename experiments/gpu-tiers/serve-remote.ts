/**
 * Serve the gpu-tiers spike to another machine (e.g. over Tailscale) and
 * collect what its real GPU measures.
 *
 *   node gpu-tiers/serve-remote.ts [--port 5174]
 *   then open http://<this machine>:5174/gpu-tiers/remote.html there and click Run.
 *
 * Results land in gpu-tiers/results-hazel.json (one file per run, overwritten).
 */
import { writeFileSync } from "node:fs"
import { createServer } from "vite"
import { root } from "../lib/browser.ts"

const i = process.argv.indexOf("--port")
const port = i < 0 ? 5174 : Number(process.argv[i + 1])
const out = new URL("./results-hazel.json", import.meta.url)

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
          process.stdout.write(`results from ${data.renderer}: ${data.rows.length} rows → ${out.pathname}\n`)
          res.writeHead(200, { "content-type": "application/json" }).end("{}")
        })
      })
    }
  }]
})
await server.listen()
process.stdout.write(`serving ${root} on port ${port}\n`)
