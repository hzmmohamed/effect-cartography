import { fileURLToPath } from "node:url"
import typegpu from "unplugin-typegpu/vite"
import { defineConfig } from "vite"

const repo = fileURLToPath(new URL("..", import.meta.url))

/**
 * Spikes are plain pages under this folder (profile/index.html, …), served
 * with `port: 0`. STAGEMAP_MAPLIBRE_DEV=1 swaps in MapLibre's unminified build
 * so CPU profiles carry real function names.
 *
 * `unplugin-typegpu` turns `'use gpu'` functions into TypeGPU's IR; it skips
 * files that never mention typegpu, so only typegpu/ is touched.
 */
export default defineConfig({
  plugins: [typegpu({ include: [/\/experiments\/typegpu\/.*\.ts$/] })],
  resolve: {
    alias: process.env.STAGEMAP_MAPLIBRE_DEV === "1"
      ? [{ find: /^maplibre-gl$/, replacement: fileURLToPath(new URL("./node_modules/maplibre-gl/dist/maplibre-gl-dev.mjs", import.meta.url)) }]
      : []
  },
  optimizeDeps: { exclude: ["maplibre-gl"] },
  worker: { format: "es" },
  server: { fs: { allow: [repo] } }
})
