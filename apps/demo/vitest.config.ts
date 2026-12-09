// Tests run without the dev server's plugins (tile middleware, backend baking).
import { defineConfig } from "vitest/config"

export default defineConfig({ test: { include: ["test/**/*.test.ts"] } })
