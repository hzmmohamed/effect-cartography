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

export default defineConfig({
  plugins: [tiles()],
  // MapLibre 6 loads its worker relative to its own module; pre-bundling breaks that URL.
  optimizeDeps: { exclude: ["maplibre-gl"] },
  worker: { format: "es" },
  build: { chunkSizeWarningLimit: 2000 }
})
