// setDataUnchecked skips runtime checks because its parameter type is the proof:
// rows that don't match the source's Schema type don't compile. Data typed
// `unknown` has to go through Runtime.load, which checks it.
import { Runtime, Source } from "../src/index.ts"
import { stops } from "./setup.ts"

declare const live: Runtime.Live
const geometry = { type: "Point", coordinates: [31.2, 30] } as const

live.setDataUnchecked(stops, [{ geometry, properties: { id: "a", route: "R1", riders: 3, mode: "bus" } }])

// @ts-expect-error riders is a number, not a string
live.setDataUnchecked(stops, [{ geometry, properties: { id: "a", route: "R1", riders: "3", mode: "bus" } }])

// @ts-expect-error "tram" is not one of the source's modes
live.setDataUnchecked(stops, [{ geometry, properties: { id: "a", route: "R1", riders: 3, mode: "tram" } }])

// @ts-expect-error a required field (route) is missing
live.setDataUnchecked(stops, [{ geometry, properties: { id: "a", riders: 3, mode: "bus" } }])

declare const fromTheWire: unknown
// @ts-expect-error unknown data can't take the fast path without a cast
live.setDataUnchecked(stops, fromTheWire)
export const checked = Runtime.load(live, stops, fromTheWire) // the checked path accepts it

// @ts-expect-error an envelope's features are typed by the source too
Source.envelope(stops, [{ geometry, properties: { id: 1 } }])
