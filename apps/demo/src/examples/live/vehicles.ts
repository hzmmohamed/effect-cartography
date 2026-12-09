// Live vehicle positions: one Schema for the producer (a server, a worker),
// the loader that checks what arrives, and the style that draws it.
import { Expr, Layer, Runtime, Source, Style } from "@stagemap/style"
import * as Schema from "effect/Schema"
import { center } from "../../data.ts"

export const Occupancy = Schema.Literals(["empty", "seats", "standing", "full"])

export const vehicles = Source.geojson("vehicles", {
  schema: Schema.Struct({
    id: Schema.String,
    route: Schema.String,
    speed: Schema.Number, // km/h
    heading: Schema.Number, // degrees
    occupancy: Occupancy
  }),
  geometry: "Point",
  idField: "id"
})
export type Vehicle = Source.PropertiesOf<typeof vehicles>

/**
 * The same source as an older producer build knew it: no "full" occupancy yet.
 * Its rows are still valid today, but its schema hash differs, so `HashMatch`
 * can't take its word for it and checks every record.
 */
export const vehiclesV1 = Source.geojson("vehicles", {
  schema: Schema.Struct({
    id: Schema.String,
    route: Schema.String,
    speed: Schema.Number,
    heading: Schema.Number,
    occupancy: Schema.Literals(["empty", "seats", "standing"])
  }),
  geometry: "Point",
  idField: "id"
})

export const vehicleStyle = Style.make(
  Layer.background("paper", { color: Expr.theme("paper") }),
  Layer.circle("vehicle-dots", vehicles, (v) => ({
    radius: Expr.mul(Expr.interpolate(Expr.zoom, [[10, 1.5], [16, 6]]), Expr.add(0.6, Expr.div(Expr.clamp(v.speed, 0, 60), 60))),
    color: Expr.match(v.occupancy, {
      empty: Expr.theme("muted"),
      seats: Expr.theme("ink"),
      standing: Expr.theme("accent"),
      full: Expr.theme("warning")
    })
  }))
)

/**
 * A simulated feed: `n` vehicles drifting around Cairo. Each `tick()` builds
 * fresh objects, as a decoded socket message would be, so nothing is shared
 * between what was checked last time and what arrives now.
 */
export const fleet = (n: number, seed = 7) => {
  let s = seed
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647)
  const occupancy: ReadonlyArray<Vehicle["occupancy"]> = ["empty", "seats", "seats", "standing", "full"]
  const xs = new Float64Array(n), ys = new Float64Array(n), hd = new Float64Array(n), sp = new Float64Array(n)
  const occ = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    xs[i] = center[0] + (rand() - 0.5) * 0.3
    ys[i] = center[1] + (rand() - 0.5) * 0.22
    hd[i] = rand() * 360
    sp[i] = 10 + rand() * 40
    occ[i] = Math.floor(rand() * occupancy.length)
  }
  return {
    n,
    tick(): Array<Runtime.Feature<Vehicle>> {
      const out = new Array<Runtime.Feature<Vehicle>>(n)
      for (let i = 0; i < n; i++) {
        hd[i] = (hd[i]! + (rand() - 0.5) * 20 + 360) % 360
        sp[i] = Math.max(0, Math.min(60, sp[i]! + (rand() - 0.5) * 6))
        const step = sp[i]! * 2.5e-7 * 100 // ≈ distance per 100 ms tick, exaggerated
        const r = (hd[i]! * Math.PI) / 180
        xs[i] = xs[i]! + Math.sin(r) * step
        ys[i] = ys[i]! + Math.cos(r) * step
        if (Math.abs(xs[i]! - center[0]) > 0.18) hd[i] = (360 - hd[i]!) % 360
        if (Math.abs(ys[i]! - center[1]) > 0.13) hd[i] = (540 - hd[i]!) % 360
        if (rand() < 0.002) occ[i] = Math.floor(rand() * occupancy.length)
        out[i] = {
          geometry: { type: "Point", coordinates: [xs[i]!, ys[i]!] },
          properties: { id: `V${i}`, route: `R${(i % 12) + 1}`, speed: Math.round(sp[i]!), heading: Math.round(hd[i]!), occupancy: occupancy[occ[i]!]! }
        }
      }
      return out
    }
  }
}
