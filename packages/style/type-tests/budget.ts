// Budgets are typed: limits are numbers with known names, models are a closed set,
// and the report says pass or over.
import { Budget, Compile } from "../src/index.ts"

export const ok = Budget.make({ name: "kiosk", model: "maplibre", limits: { msPerChange: 50, bytesPerTile: 200_000 }, source: "chosen" })

export const typo = Budget.make({
  name: "typo",
  model: "maplibre",
  // @ts-expect-error `msPerChanges` is not a limit: a typo can't silently switch a check off
  limits: { msPerChanges: 50 },
  source: "chosen"
})

export const notANumber = Budget.make({
  name: "string",
  model: "node-tree",
  // @ts-expect-error a limit is a number, not a string
  limits: { nodes: "400" },
  source: "chosen"
})

export const unknownModel = Budget.make({
  name: "gpu",
  // @ts-expect-error the cost model is "maplibre" or "node-tree"
  model: "vulkan",
  limits: {},
  source: "chosen"
})

// @ts-expect-error extend checks limit names too
export const badExtend = Budget.extend(Budget.ax333.hard, "x", { zoomErr: 0.2 })

// @ts-expect-error hints need feature counts
export const noCounts: Budget.Hints = { zoom: 14 }

export const status = (c: Compile.Compiled): "pass" | "over" | undefined => c.report.budget?.status
// @ts-expect-error a check's status is "pass" or "over", nothing else
export const wrong: "fail" | undefined = (null as unknown as Compile.Compiled).report.budget?.checks[0]?.status
