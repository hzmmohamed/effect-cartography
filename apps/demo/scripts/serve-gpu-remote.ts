/**
 * Serve the demo to another machine (e.g. over Tailscale) and collect what its
 * real GPU measures with the GPU tab's remote runner.
 *
 *   pnpm --filter demo serve:gpu-remote [--port 5174]
 *   then open http://<this machine>:5174/gpu-remote.html there and click Run.
 *
 * Results land in src/generated/bench-gpu-remote.json (overwritten per run).
 * Port 5173 is left alone: that's the usual dev server.
 */
import { writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { createServer, type ViteDevServer } from "vite"

export interface Options {
  readonly port: number
  readonly host?: string
  /** Called with each POSTed result. */
  readonly onResults: (data: { readonly renderer: string; readonly rows: ReadonlyArray<unknown> }) => void
}

/** A Vite dev server for the demo, plus `POST /__results`. */
export const serve = async (options: Options): Promise<ViteDevServer> => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    server: { host: options.host, port: options.port, strictPort: options.port !== 0, allowedHosts: true },
    logLevel: "error",
    plugins: [{
      name: "collect-results",
      configureServer(s) {
        s.middlewares.use("/__results", (req, res) => {
          if (req.method !== "POST") return void res.writeHead(405).end()
          let body = ""
          req.on("data", (c) => (body += c))
          req.on("end", () => {
            options.onResults(JSON.parse(body))
            res.writeHead(200, { "content-type": "application/json" }).end("{}")
          })
        })
      }
    }]
  })
  await server.listen()
  return server
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const i = process.argv.indexOf("--port")
  const port = i < 0 ? 5174 : Number(process.argv[i + 1])
  if (port === 5173) throw new Error("5173 is the dev server's port; pick another")
  const out = new URL("../src/generated/bench-gpu-remote.json", import.meta.url)
  const server = await serve({
    port,
    host: "0.0.0.0",
    onResults: (data) => {
      writeFileSync(out, JSON.stringify(data, null, 2))
      process.stdout.write(`results from ${data.renderer}: ${data.rows.length} rows → ${out.pathname}\n`)
    }
  })
  process.stdout.write(`serving the demo on port ${port}: open http://<this machine>:${port}/gpu-remote.html\n`)
  void server
}
