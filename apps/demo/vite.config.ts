import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { defineConfig, type ViteDevServer } from "vite"

/**
 * Serve /tiles/<source>/<z>/<x>/<y>.pbf from the dev server, so the Split
 * page's "HTTP server" placement needs no extra process. The handler is
 * loaded through Vite (ssrLoadModule) so it runs the same TypeScript as the
 * page. Static builds (`vite build`) have no server: that placement reports
 * the failed requests instead.
 */
const tiles = () => ({
  name: "stagemap-tiles",
  configureServer(server: ViteDevServer) {
    server.middlewares.use("/tiles", (req, res, next) => {
      server.ssrLoadModule("/src/split/server.ts").then(
        (m) => (m as typeof import("./src/split/server.ts")).handle(req, res, next),
        next
      )
    })
    // the Pick page's server placement: single picks and pick tiles
    server.middlewares.use("/pick", (req, res, next) => {
      server.ssrLoadModule("/src/pick/server.ts").then(
        (m) => (m as typeof import("./src/pick/server.ts")).handle(req, res, next),
        next
      )
    })
  }
})

/**
 * The Backends page: a local XYZ/TileJSON server under /xyz, and the static
 * files it reads (pre-styled PMTiles, FlatGeobuf) baked into public/backends/
 * on start when missing or made for other plans (scripts/gen-backends.ts).
 */
const backends = () => ({
  name: "stagemap-backends",
  buildStart() {
    execFileSync(process.execPath, ["scripts/gen-backends.ts", "--if-stale"], { cwd: fileURLToPath(new URL(".", import.meta.url)), stdio: "inherit" })
    // COGP files need the cogp CLI (downloaded on first use): without it the COGP option falls back to the live server
    try {
      execFileSync(process.execPath, ["scripts/gen-cogp.ts", "--if-stale"], { cwd: fileURLToPath(new URL(".", import.meta.url)), stdio: "inherit" })
    } catch (e) {
      console.warn(`[gen-cogp] skipped: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`)
    }
  },
  configureServer(server: ViteDevServer) {
    server.middlewares.use("/xyz", (req, res, next) => {
      server.ssrLoadModule("/src/backends/server.ts").then(
        (m) => (m as typeof import("./src/backends/server.ts")).handle(req, res, next),
        next
      )
    })
  }
})

export default defineConfig({
  // "/" for dev; the GitHub Pages build sets STAGEMAP_BASE=/effect-cartography/
  base: process.env.STAGEMAP_BASE ?? "/",
  plugins: [tiles(), backends()],
  // MapLibre 6 loads its worker relative to its own module; pre-bundling breaks that URL.
  optimizeDeps: { exclude: ["maplibre-gl"] },
  worker: { format: "es" },
  build: { chunkSizeWarningLimit: 2000 }
})
