import { defineConfig } from "vite"

export default defineConfig({
  // MapLibre 6 loads its worker relative to its own module; pre-bundling breaks that URL.
  optimizeDeps: { exclude: ["maplibre-gl"] },
  build: { chunkSizeWarningLimit: 2000 }
})
