import { Compile, Expr, Layer, Recorder, Runtime, State, Status, Style, Target, type Theme } from "@stagemap/style"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import * as Gpu from "../src/Gpu.ts"
import { at, lines, stops, Z } from "./fixture.ts"

const palette = {
  paper: "#ffffff", land: "#eeeeee", water: "#aaccee", ink: "#111111",
  muted: "#888888", accent: "#ff6600", warning: "#cc0000", halo: "#ffffff"
} as Theme.Palette
const route = State.key("route", Schema.NullOr(Schema.String), null)
const Sel = Status.define("sel", ["Off", "On"])

const style = Style.make(
  Layer.line("lines", lines, (l) => ({
    width: 8,
    join: "round",
    visibleWhen: Expr.any(Expr.isNull(Expr.state(route)), Expr.eq(l.route, Expr.state(route)))
  })),
  Layer.circle("dots", stops, (s) => ({
    radius: Expr.match(Expr.status(stops, Sel), { Off: 6, On: 12 }),
    visibleWhen: Expr.any(Expr.isNull(Expr.state(route)), Expr.eq(s.route, Expr.state(route)))
  }))
)

const boot = () => {
  const compiled = Compile.compileSync(style, palette, { target: Target.gpu() })
  const rec = Recorder.make(compiled.spec)
  const layers: Array<string> = []
  const map = Object.assign(rec, {
    addLayer: (l: { id: string }) => void layers.push(l.id),
    removeLayer: () => {},
    moveLayer: () => {},
    getLayer: (id: string) => layers.includes(id) || undefined,
    triggerRepaint: () => {},
    once: () => {}
  })
  rec.zoom = Z
  const live = Runtime.attach(map, compiled)
  const pt = (px: number, py: number) => {
    const p = at(px, py)
    return [p.lng, p.lat] as const
  }
  live.setDataUnchecked(stops, [
    { geometry: { type: "Point", coordinates: pt(100, 100) }, properties: { id: "a", route: "R1" } },
    { geometry: { type: "Point", coordinates: pt(104, 100) }, properties: { id: "b", route: "R2" } }
  ])
  live.setDataUnchecked(lines, [
    { geometry: { type: "LineString", coordinates: [pt(0, 300), pt(200, 300), pt(200, 500)] }, properties: { id: "L1", route: "R1" } }
  ])
  return live
}

const pick = (live: Runtime.Live, px: number, py: number) =>
  Gpu.pickSync(live, { point: at(px, py), zoom: Z })?.id

describe("Gpu pick", () => {
  it("picks the topmost visible primitive, with its radius from the shader logic", () => {
    const live = boot()
    expect(pick(live, 105, 100)).toBe("b") // b is drawn after a
    expect(pick(live, 97, 100)).toBe("a")
    expect(pick(live, 100, 120)).toBeUndefined()
    expect(pick(live, 100, 302)).toBe("L1")
    expect(pick(live, 203, 400)).toBe("L1")
    expect(pick(live, 100, 306)).toBeUndefined() // 6 px from the axis of an 8 px line
  })

  it("honours state and status", () => {
    const live = boot()
    live.setState(route, "R1")
    expect(pick(live, 105, 100)).toBe("a") // b is hidden: the one beneath it
    live.setState(route, "R2")
    expect(pick(live, 100, 302)).toBeUndefined()
    live.setState(route, null)
    expect(pick(live, 100, 109)).toBeUndefined()
    live.setStatus(stops, "a", Sel.On) // radius 12
    expect(pick(live, 100, 109)).toBe("a")
  })
})
