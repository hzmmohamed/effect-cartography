/** The demo's `stop-dots` layer and the bridge for its source: what every file in this spike compiles. */
import type { Layer } from "@stagemap/style"
import { stopDots } from "../../apps/demo/src/examples/staged/kit.ts"
import { load, stops } from "../../apps/demo/src/examples/staged/model.ts"
import * as Bridge from "./Bridge.ts"
import { compileCircle } from "./Tgsl.ts"

export const dots = stopDots.layers.find((l) => l.id === "stop-dots") as Layer.Layer

/** `route` and `mode` from the Schema, `load` from the derivation. `id` and `name` stay on the CPU. */
export const bridge = Bridge.make(stops, { fields: ["route", "mode"], derived: { load } })

export const compiled = compileCircle(dots, bridge)
