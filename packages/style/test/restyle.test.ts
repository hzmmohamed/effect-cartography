import { describe, expect, it } from "vitest"
import { Compile, Expr, Layer, Recorder, Runtime, Style, Theme } from "../src/index.ts"
import { light, stops, style } from "./fixture.ts"

const dark = Theme.extend(light, { paper: "#10141a", ink: "#e6edf3", accent: "#ff922b" })

const boot = () => {
  const compiled = Compile.compileSync(style, light)
  const rec = Recorder.make(compiled.spec)
  return { rec, live: Runtime.attach(rec, compiled) }
}

describe("restyle as a property diff", () => {
  it("a theme switch is setPaintProperty calls only: no setStyle, data untouched", () => {
    const { rec, live } = boot()
    live.setDataUnchecked(stops, [
      { geometry: { type: "Point", coordinates: [31.2, 30] }, properties: { id: "S1", name: "a", route: "R1", riders: 10, capacity: 100, mode: "bus" } }
    ])
    rec.take()
    live.restyle(Compile.compileSync(style, dark))
    const ops = rec.take()
    expect(ops.length).toBeGreaterThan(0)
    expect(ops.every((o) => o.op === "setPaintProperty")).toBe(true)
    expect(rec.data.get("stops")!.features).toHaveLength(1)
    const bg = ops.find((o) => o.op === "setPaintProperty" && o.layer === "paper")
    expect(bg).toMatchObject({ name: "background-color", value: "#10141a" })
  })

  it("an unchanged style sends nothing", () => {
    const { rec, live } = boot()
    rec.take()
    live.restyle(Compile.compileSync(style, light))
    expect(rec.take()).toEqual([])
  })

  it("falls back to setStyle when the map can't apply a change directly", () => {
    const { rec, live } = boot()
    rec.take()
    // a new layer needs addLayer, which the Recorder doesn't implement
    const more = style.pipe(Style.concat(Style.make(Layer.circle("halo", stops, () => ({ radius: Expr.lit(9) })))))
    live.restyle(Compile.compileSync(more, light))
    expect(rec.take().map((o) => o.op)).toEqual(["setStyle"])
  })

  it("propertyDiff reports what a full MapLibre map could apply", () => {
    const calls: Array<string> = []
    const map = {
      ...Recorder.make(Compile.compileSync(style, light).spec),
      addLayer: (layer: { id: string }) => calls.push(`addLayer ${layer.id}`)
    }
    const more = style.pipe(Style.concat(Style.make(Layer.circle("halo", stops, () => ({ radius: Expr.lit(9) })))))
    const cmds = Runtime.propertyDiff(map, Compile.compileSync(style, light).spec, Compile.compileSync(more, light).spec)
    expect(cmds?.map((c) => c.command)).toEqual(["addLayer"])
  })
})
