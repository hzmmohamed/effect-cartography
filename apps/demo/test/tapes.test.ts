/// <reference types="node" />
// Golden logs of the demo session on every target: "which MapLibre calls does
// this session make on each renderer" as a snapshot. A change to the compiler,
// the runtime or the style that changes a call shows up here, at its frame.
import { Tape } from "@stagemap/style"
import { describe, expect, it } from "vitest"
import { demoTape, libraryFor, targets } from "../src/tapes/session.ts"

describe("the demo session's golden logs", () => {
  for (const [key, target] of Object.entries(targets)) {
    it(`${key}: ${target.name}`, async () => {
      const logs = Tape.golden(demoTape(), libraryFor(target))
      await expect(Tape.formatGolden(logs)).toMatchFileSnapshot(`./golden/demo-session.${key}.txt`)
    })
  }

  it("is a small tape", () => {
    const text = Tape.encode(demoTape())
    expect(Tape.decode(text)).toEqual(demoTape())
    expect(text.length).toBeLessThan(1200)
  })

  it("web and native part at the first state change; legacy already at the hover", () => {
    const tape = demoTape()
    const web = Tape.golden(tape, libraryFor(targets.web))
    expect(Tape.firstDivergence(web, Tape.golden(tape, libraryFor(targets.native)))).toBe(90)
    expect(Tape.firstDivergence(web, Tape.golden(tape, libraryFor(targets.legacy)))).toBe(30)
  })

  it("a fork at any frame diverges there", () => {
    const tape = demoTape()
    const lib = libraryFor(targets.web)
    const base = Tape.golden(tape, lib)
    for (const at of [45, 90, 150, 200]) {
      const forked = Tape.fork(tape, at, [{ frame: at, event: { _tag: "SetState", key: "selectedRoute", value: "R7" } }])
      expect(Tape.firstDivergence(base, Tape.golden(forked, lib)), `fork at ${at}`).toBe(at)
    }
  })
})
