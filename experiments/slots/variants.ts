/**
 * Styles built to make slots explode, each a small edit of the demo's stop
 * dots, so the slot count can be read against what the edit adds.
 */
import { Expr, type Layer as L, State } from "@stagemap/style"
import * as Schema from "effect/Schema"
import type { Node } from "../../packages/style/src/internal/node.ts"
import { load, StopStatus, stops } from "../../apps/demo/src/examples/staged/model.ts"
import { modeColor } from "../../apps/demo/src/examples/staged/kit.ts"

type Layer = L.Layer

export const minLoad = State.key("minLoad", Schema.Number, 1)
export const hiddenStop = State.key("hiddenStop", Schema.NullOr(Schema.String), null)
export const district = State.key("district", Schema.NullOr(Schema.String), null)

const get = (field: string): Node => ({ _tag: "Get", source: "stops", field })
const status = Expr.status(stops, StopStatus)

export const variants = (layers: ReadonlyArray<Layer>): Array<{ readonly name: string; readonly what: string; readonly layers: ReadonlyArray<Layer> }> => {
  const dots = layers.find((l) => l.id === "stop-dots")!
  const others = layers.filter((l) => l !== dots)
  const withDots = (patch: Partial<Layer>) => [...others, { ...dots, ...patch, paint: { ...dots.paint, ...(patch.paint ?? {}) } } as Layer]
  const byMode = modeColor(Expr.make<"bus" | "metro" | "microbus", "feature:stops">(get("mode")))
  return [
    { name: "demo", what: "the demo style as it is", layers },
    {
      name: "threshold-in-state",
      what: "stop colour compares a continuous field with state: when(load > state(minLoad), warning, mode colour)",
      layers: withDots({
        paint: {
          "circle-color": Expr.match(status, {
            Idle: Expr.when(Expr.gt(load, Expr.state(minLoad)), Expr.theme("warning"), byMode),
            Hovered: Expr.theme("accent"),
            Selected: Expr.theme("accent")
          }).node
        }
      })
    },
    {
      name: "id-in-state",
      what: "visibility keyed on the feature id: hide one stop by state(hiddenStop)",
      layers: withDots({ visibleWhen: Expr.all(Expr.make<boolean, "state" | "feature:stops">(dots.visibleWhen!), Expr.neq(Expr.make<string, "feature:stops">(get("id")), Expr.state(hiddenStop))).node })
    },
    {
      name: "continuous-ramp",
      what: "stop colour is a ramp over a continuous field between two theme tokens",
      layers: withDots({ paint: { "circle-color": Expr.interpolate(Expr.clamp(load, 0, 1.5), [[0, Expr.theme("ink")], [1.5, Expr.theme("warning")]]).node } })
    },
    {
      name: "two-class-dimensions",
      what: "visibility reads the route and a 20-value district, each against its own state key",
      layers: withDots({
        visibleWhen: Expr.all(
          Expr.make<boolean, "state" | "feature:stops">(dots.visibleWhen!),
          Expr.any(Expr.isNull(Expr.state(district)), Expr.eq(Expr.make<string, "feature:stops">(get("district")), Expr.state(district)))
        ).node
      })
    }
  ]
}
