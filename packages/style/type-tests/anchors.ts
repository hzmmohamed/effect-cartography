// Layer ids are tracked in the Style's type, so anchors are checked.
import { Expr, Layer, Style } from "../src/index.ts"
import { stops } from "./setup.ts"

const base = Style.make(Layer.background("paper", { color: "#ffffff" }), Layer.background("labels", {}))
const overlay = Style.make(Layer.circle("stop-dots", stops, () => ({ radius: Expr.zoom })))

export const ok = base.pipe(Style.insertBefore("labels", overlay))
// @ts-expect-error "lables" is not a layer of `base`
export const typo = base.pipe(Style.insertBefore("lables", overlay))
