/**
 * Palette slots, measured in Node: cooked planes (question 1), one slot table
 * shared with pick tiles (questions 2 and 3), and when slots explode.
 *
 *   node slots/run.ts [--n 600,10000,50000] [--z 12,14] [--depth 4,8] [--budget 64]
 *
 * Writes slots/results.json. Prints progress as it goes; each step checks a
 * deadline (5 minutes in all) and stops the run if it is past it.
 */
import { Features, Raster, Spec as PickSpec } from "@stagemap/pick"
import { type Layer as L, Style } from "@stagemap/style"
import { writeFileSync } from "node:fs"
import { gzipSync } from "node:zlib"
import { center, data as demoData, layers as demoLayers, palettes, routeIds } from "../pocketjs/target/demo.ts"
import { selectedRoute } from "../../apps/demo/src/examples/staged/model.ts"
import * as P from "./Planes.ts"
import * as Slots from "./Slots.ts"
import { variants } from "./variants.ts"

type Layer = L.Layer
const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? fallback : process.argv[i + 1]!
}
const counts = arg("n", "600,10000,50000").split(",").map(Number)
const zooms = arg("z", "12,14").split(",").map(Number)
const depths = arg("depth", "4,8").split(",").map(Number)
const budget = Number(arg("budget", "64"))
const started = performance.now()
const deadline = started + 5 * 60_000
const log = (...xs: Array<unknown>) => process.stdout.write(`${((performance.now() - started) / 1000).toFixed(1)}s ${xs.join(" ")}\n`)
const step = (label: string) => {
  if (performance.now() > deadline) throw new Error(`past the 5 minute cap before: ${label}`)
  log(label)
}
const median = (xs: Array<number>) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!
const timed = (f: () => void, reps = 5) => {
  const out: Array<number> = []
  for (let i = 0; i < reps; i++) {
    const t = performance.now()
    f()
    out.push(performance.now() - t)
  }
  return +median(out).toFixed(2)
}
const kb = (b: number) => +(b / 1024).toFixed(1)
const gz = (b: Uint8Array) => gzipSync(b, { level: 6 }).length

const layers = demoLayers.filter((l): l is Layer => l.type !== "background")
const states: Array<Readonly<Record<string, unknown>>> = [{}, ...routeIds.map((r) => ({ [selectedRoute.name]: r }))]
const light = { palette: palettes.light }
const paperOf = (p: { readonly paper: string }) => Slots.rgba(p.paper)

const results: Record<string, unknown> = { node: process.version, args: { counts, zooms, depths, budget } }
const q1: Array<Record<string, unknown>> = []
const q3pick: Array<Record<string, unknown>> = []

for (const n of counts) {
  step(`== ${n} stops`)
  const data = demoData(n) as unknown as Readonly<Record<string, ReadonlyArray<P.Feature>>>
  const table = Slots.make(layers, data, { budget })
  const ents = P.entries()

  for (const z of zooms) {
    step(`z${z}: elements`)
    const all = P.elements(table, ents, data, z)
    const c = P.worldPixel(center[0], center[1], z)
    const t0 = { x: Math.floor(c.x / P.SIZE), y: Math.floor(c.y / P.SIZE) }
    const tiles = [-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dx) => P.inTile(all, t0.x + dx, t0.y + dy)))

    step(`z${z}: planes A, B, C×${depths.join("/")}`)
    const A = tiles.map((t) => P.planeA(t.els))
    const B = tiles.map((t) => P.planesB(t.els))
    const dicts = depths.map(() => P.stacks())
    const C = depths.map((d, di) => tiles.map((t) => P.candidates(t.els, d, dicts[di]!)))
    // E: A's plane plus a patch from the deepest candidate stacks
    const dE = depths.length - 1
    const E = C[dE]!.map((cc) => P.patch(cc, dicts[dE]!))

    // D-min: stacks that resolve to the same entry under every reachable state are one palette entry
    const signatures = depths.map((_, di) => {
      const perState = states.map((state) => P.resolveStacks(dicts[di]!, P.shownEntries(table, ents, Slots.visibility(table, state)), Uint32Array.from(ents.list.keys()), 0))
      const sig = new Map<string, number>()
      const of = dicts[di]!.list.map((_, s) => {
        const k = perState.map((r) => r[s]).join(",")
        let id = sig.get(k)
        if (id === undefined) sig.set(k, id = sig.size)
        return id
      })
      const maxPerTile = Math.max(...C[di]!.map((cc) => new Set(Array.from(cc.pixels, (g) => of[g]!)).size))
      return { global: sig.size, maxPerTile }
    })

    // exactness against a re-render, for every state
    step(`z${z}: exactness over ${states.length} states`)
    const paper = paperOf(palettes.light)
    const colour = Slots.colours(table, ents.list, light)
    colour[0] = paper
    const px = P.SIZE * P.SIZE
    const ref = new Uint32Array(px), got = new Uint32Array(px), plane = new Uint16Array(px)
    const wrong: Record<string, Array<number>> = { A: [], B: [], B0: [], E: [], ...Object.fromEntries(depths.flatMap((d) => [[`C${d}`, []], [`D${d}`, []]])) }
    const drawn: Array<number> = []
    for (const state of states) {
      const classShown = Slots.visibility(table, state)
      const shown = P.shownEntries(table, ents, classShown)
      const clutA = colour.map((v, e) => (shown[e] ? v : paper))
      const resolved = dicts.map((d) => P.resolveStacks(d, shown, colour, paper))
      const tally: Record<string, number> = Object.fromEntries(Object.keys(wrong).map((k) => [k, 0]))
      let drew = 0
      tiles.forEach((t, ti) => {
        plane.fill(0)
        P.paint(t.els, (p, i) => (plane[p] = t.els[i]!.entry), (e) => classShown[e.cls] === 1)
        P.lookup(plane, colour, ref)
        for (let p = 0; p < px; p++) if (plane[p]) drew++
        const diff = (k: string) => {
          let w = 0
          for (let p = 0; p < px; p++) if (got[p] !== ref[p]) w++
          tally[k]! += w
        }
        P.lookup(A[ti]!, clutA, got)
        diff("A")
        P.applyPatch(E[ti]!, resolved[dE]!, got)
        diff("E")
        P.composeB(B[ti]!, classShown, colour, paper, got, true)
        diff("B")
        P.composeB(B[ti]!, classShown, colour, paper, got, false)
        diff("B0")
        depths.forEach((d, di) => {
          P.composeC(C[di]![ti]!, dicts[di]!, shown, colour, paper, got)
          diff(`C${d}`)
          P.lookup(C[di]![ti]!.pixels, resolved[di]!, got)
          diff(`D${d}`)
        })
      })
      drawn.push(drew)
      for (const k of Object.keys(wrong)) wrong[k]!.push(tally[k]!)
    }

    // bytes, per tile, averaged over the 9
    step(`z${z}: bytes`)
    const mean = (f: (ti: number) => number) => kb(tiles.reduce((s, _, ti) => s + f(ti), 0) / tiles.length)
    const bytes: Record<string, { packbits: number; gzip: number }> = {
      A: { packbits: mean((ti) => P.packbits(P.u8(A[ti]!))), gzip: mean((ti) => gz(P.u8(A[ti]!))) },
      B: {
        packbits: mean((ti) => B[ti]!.reduce((s, pl) => s + P.packbits(P.u8(pl.entry)) + P.packbits(P.bytesOf(Uint16Array.from(pl.order))), 0)),
        gzip: mean((ti) => B[ti]!.reduce((s, pl) => s + gz(P.u8(pl.entry)) + gz(P.bytesOf(Uint16Array.from(pl.order))), 0))
      },
      B0: {
        packbits: mean((ti) => B[ti]!.reduce((s, pl) => s + P.packbits(P.u8(pl.entry)), 0)),
        gzip: mean((ti) => B[ti]!.reduce((s, pl) => s + gz(P.u8(pl.entry)), 0))
      }
    }
    bytes.E = {
      packbits: mean((ti) => P.packbits(P.u8(A[ti]!)) + P.packbits(E[ti]!.plane instanceof Uint8Array ? E[ti]!.plane as Uint8Array : P.bytesOf(E[ti]!.plane as Uint16Array)) + E[ti]!.local * 4),
      gzip: mean((ti) => gz(P.u8(A[ti]!)) + gz(E[ti]!.plane instanceof Uint8Array ? E[ti]!.plane as Uint8Array : P.bytesOf(E[ti]!.plane as Uint16Array)) + E[ti]!.local * 4)
    }
    depths.forEach((d, di) => {
      // D as a CLUT tile: a per-tile index plane (8 bits while a tile has ≤ 256 stacks) plus the tile's stack table
      const tileBytes = (ti: number) => {
        const cc = C[di]![ti]!
        const ids = [...new Set(cc.pixels)]
        const local = new Map(ids.map((g, i) => [g, i]))
        const idx = cc.pixels.map((g) => local.get(g)!)
        const plane8 = ids.length <= 256 ? P.u8(idx) : P.bytesOf(Uint16Array.from(idx))
        const tableBytes = ids.reduce((s, g) => s + 1 + dicts[di]!.list[g]!.length, 0)
        return { plane8, tableBytes }
      }
      bytes[`D${d}`] = {
        packbits: mean((ti) => {
          const t = tileBytes(ti)
          return P.packbits(t.plane8) + t.tableBytes
        }),
        gzip: mean((ti) => {
          const t = tileBytes(ti)
          return gz(t.plane8) + t.tableBytes
        })
      }
      bytes[`C${d} (pick wire format)`] = { packbits: NaN, gzip: mean((ti) => gz(P.packStacks(C[di]![ti]!, dicts[di]!, `t${ti}`))) }
    })

    // costs: a route filter and a theme switch over the 9 tiles
    step(`z${z}: costs`)
    const filter = { [selectedRoute.name]: routeIds[0] }
    const classShown = Slots.visibility(table, filter)
    const shown = P.shownEntries(table, ents, classShown)
    const out = new Uint32Array(px)
    const dark = { palette: palettes.dark }
    const darkPaper = paperOf(palettes.dark)
    const cost: Record<string, Record<string, number>> = {
      rerender: {
        route: timed(() => {
          for (const t of tiles) {
            plane.fill(0)
            P.paint(t.els, (p, i) => (plane[p] = t.els[i]!.entry), (e) => classShown[e.cls] === 1)
            P.lookup(plane, colour, out)
          }
        }),
        theme: timed(() => {
          const col = Slots.colours(table, ents.list, dark)
          col[0] = darkPaper
          for (const t of tiles) {
            plane.fill(0)
            P.paint(t.els, (p, i) => (plane[p] = t.els[i]!.entry))
            P.lookup(plane, col, out)
          }
        })
      },
      // palette only: what a CLUT consumer (a GPU texture, PocketJS PSM_T8) pays; + expand: when it needs RGBA pixels
      A: {
        paletteRoute: timed(() => void Slots.clut(table, ents.list, { palette: palettes.light, state: filter }, paper), 21),
        paletteTheme: timed(() => void Slots.clut(table, ents.list, dark, darkPaper), 21),
        expand: timed(() => {
          const clutA = colour.map((v, e) => (shown[e] ? v : paper))
          for (let ti = 0; ti < tiles.length; ti++) P.lookup(A[ti]!, clutA, out)
        })
      },
      E: {
        paletteRoute: timed(() => {
          void Slots.clut(table, ents.list, { palette: palettes.light, state: filter }, paper)
          P.resolveStacks(dicts[dE]!, shown, colour, paper)
        }, 21),
        expand: timed(() => {
          const clutA = colour.map((v, e) => (shown[e] ? v : paper))
          const res = P.resolveStacks(dicts[dE]!, shown, colour, paper)
          for (let ti = 0; ti < tiles.length; ti++) {
            P.lookup(A[ti]!, clutA, out)
            P.applyPatch(E[ti]!, res, out)
          }
        })
      },
      B: { compose: timed(() => B.forEach((b) => P.composeB(b, classShown, colour, paper, out, true))) },
      B0: { compose: timed(() => B.forEach((b) => P.composeB(b, classShown, colour, paper, out, false))) }
    }
    depths.forEach((d, di) => {
      cost[`C${d}`] = { compose: timed(() => C[di]!.forEach((cc) => P.composeC(cc, dicts[di]!, shown, colour, paper, out))) }
      cost[`D${d}`] = {
        paletteRoute: timed(() => {
          const col = Slots.colours(table, ents.list, light)
          col[0] = paper
          P.resolveStacks(dicts[di]!, shown, col, paper)
        }, 21),
        paletteTheme: timed(() => {
          const col = Slots.colours(table, ents.list, dark)
          col[0] = darkPaper
          P.resolveStacks(dicts[di]!, P.shownEntries(table, ents, Slots.visibility(table, {})), col, darkPaper)
        }, 21),
        expand: timed(() => {
          const res = P.resolveStacks(dicts[di]!, shown, colour, paper)
          C[di]!.forEach((cc) => P.lookup(cc.pixels, res, out))
        })
      }
    })
    const makeMs: Record<string, number> = {
      A: timed(() => tiles.forEach((t) => P.planeA(t.els)), 3),
      B: timed(() => tiles.forEach((t) => P.planesB(t.els)), 3),
      ...Object.fromEntries(depths.map((d) => [`C${d}`, timed(() => tiles.forEach((t) => P.candidates(t.els, d, P.stacks())), 3)]))
    }

    const row = {
      stops: n,
      z,
      tiles: tiles.length,
      elementsPerTile: Math.round(tiles.reduce((s, t) => s + t.els.length, 0) / tiles.length),
      slots: table.rows.length,
      classes: table.classes.length,
      cookedEntries: ents.list.length - 1,
      // differing pixels summed over the 9 tiles, per state (null, then each route)
      drawnPixels: drawn,
      wrongPixels: Object.fromEntries(Object.entries(wrong).map(([k, v]) => [k, { worst: Math.max(...v), total: v.reduce((a, b) => a + b, 0), perState: v }])),
      patch: {
        pixelsPerTile: Math.round(E.reduce((s, e) => s + e.at.length, 0) / E.length),
        shareOfDrawn: +(E.reduce((s, e) => s + e.at.length, 0) / Math.max(1, drawn[0]!)).toFixed(3),
        maxStacksPerTile: Math.max(...E.map((e) => e.local))
      },
      classPlanesPerTile: +(B.reduce((s, b) => s + b.length, 0) / B.length).toFixed(1),
      stacks: Object.fromEntries(depths.map((d, di) => [`depth${d}`, {
        global: dicts[di]!.list.length,
        maxPerTile: Math.max(...C[di]!.map((cc) => cc.local)),
        longest: Math.max(...dicts[di]!.list.map((s) => s.length)),
        truncatedPixels: C[di]!.reduce((s, cc) => s + cc.raster.truncated, 0),
        minimalGlobal: signatures[di]!.global,
        minimalMaxPerTile: signatures[di]!.maxPerTile
      }])),
      bytesPerTileKB: bytes,
      costMs9Tiles: cost,
      makeMs9Tiles: makeMs
    }
    q1.push(row)
    log(JSON.stringify({ stops: n, z, wrong: Object.fromEntries(Object.entries(row.wrongPixels).map(([k, v]) => [k, v.worst])), drawnMax: Math.max(...drawn), stacks: row.stacks, patch: row.patch, bytes }))
    log(JSON.stringify(cost))

    // ── questions 2 and 3: pick tiles from the same slot table ────────────────
    if (z === 14 && n === counts[counts.length - 1]) {
      step(`z${z}: pick tiles (pick-only vs unified)`)
      const style = Style.make(...layers)
      const spec = PickSpec.make(style, { layers: ["route-lines", "stop-dots"] })
      const specIndex = new Map(spec.layers.map((l, i) => [l.id, i]))
      const pickRows: Array<Record<string, number>> = []
      let agreeTotal = 0, agreeSame = 0, classMismatch = 0
      tiles.forEach((t, ti) => {
        // pick-only: features (not elements), its own classes (layer + column values), as PickTile.make does
        const feats: Array<Features.PickFeature> = []
        const reach: Array<number> = []
        const seen = new Set<string>()
        t.els.forEach((e) => {
          const lid = specIndex.get(layers[e.layer]!.id)
          if (lid === undefined) return
          const k = `${e.layer}/${e.feature}`
          if (seen.has(k)) return // a stop's ring and body are one pick feature; the ring (first) is the full reach
          seen.add(k)
          const src = data[layers[e.layer]!.source!.id]![e.feature]!
          feats.push({ layer: lid, id: e.id, kind: e.kind, geometry: e.geometry, properties: src.properties })
          reach.push(e.reach)
        })
        const columns = feats.map((f) => spec.layers[f.layer]!.columns.map((col) => Features.evaluate(col.node, z, f.properties) ?? null))
        const pc = new Map<string, number>()
        const pickClass = feats.map((f, i) => {
          const k = `${f.layer}|${JSON.stringify(columns[i])}`
          let c = pc.get(k)
          if (c === undefined) pc.set(k, c = pc.size)
          return c
        })
        // question 2: is pick's partition the slot table's? (pick class → one slot class)
        const toSlot = new Map<number, number>()
        feats.forEach((f, i) => {
          const sc = table.rows[table.slotOf(layers.findIndex((l) => l.id === spec.layers[f.layer]!.id), f.properties)]!.visibilityClass
          const prev = toSlot.get(pickClass[i]!)
          if (prev !== undefined && prev !== sc) classMismatch++
          toSlot.set(pickClass[i]!, sc)
        })
        const tPick = performance.now()
        const pr = Raster.rasterize(feats, reach, P.SIZE, 4, pickClass)
        const pickPacked = Raster.pack({ v: 2, key: `pick/${ti}`, z, x: 0, y: 0, level: z, layers: spec.layers.map((l) => l.id), features: feats.map((f, i) => [f.layer, f.id, ...columns[i]!]) }, pr)
        const pickMs = performance.now() - tPick
        // unified: every drawn element, classes = (slot visibility class, pickable), one stack plane for drawing and picking
        const pickable = t.els.map((e) => specIndex.has(layers[e.layer]!.id))
        const ucls = t.els.map((e, i) => e.cls * 2 + (pickable[i] ? 1 : 0))
        const tUni = performance.now()
        const ur = Raster.rasterize(t.els.map((e) => ({ layer: e.layer, id: e.id, kind: e.kind, geometry: e.geometry, properties: {} })), t.els.map((e) => e.reach), P.SIZE, 8, ucls)
        const uniPacked = Raster.pack({ v: 2, key: `uni/${ti}`, z, x: 0, y: 0, level: z, layers: layers.map((l) => l.id), features: t.els.map((e) => [e.layer, e.id, e.entry]) }, ur)
        const uniMs = performance.now() - tUni
        // draw-only stack plane (D8) for the same tile
        const drawPacked = P.packStacks(C[depths.indexOf(8) >= 0 ? depths.indexOf(8) : 0]![ti]!, dicts[depths.indexOf(8) >= 0 ? depths.indexOf(8) : 0]!, `d/${ti}`)

        // agreement: the topmost visible pickable feature, both ways, at every pixel, for three states
        for (const state of [states[0]!, states[1]!, states[5]!]) {
          const classShown = Slots.visibility(table, state)
          const visPick = feats.map((f, i) => {
            const l = spec.layers[f.layer]!
            if (!l.visible) return true
            const props = Object.fromEntries(l.columns.map((col, k) => [col.name, columns[i]![k]]))
            return Boolean(Features.evaluate(l.visible, z, props, state))
          })
          for (let p = 0; p < P.SIZE * P.SIZE; p++) {
            const a = pr.stacks[pr.pixels[p]!]!
            let fa = -1
            for (let k = 0; k < a.length; k++) if (visPick[a[k]!]) { fa = a[k]!; break }
            const b = ur.stacks[ur.pixels[p]!]!
            let fb = -1
            for (let k = 0; k < b.length; k++) if (pickable[b[k]!] && classShown[t.els[b[k]!]!.cls]) { fb = b[k]!; break }
            const ka = fa < 0 ? "" : `${spec.layers[feats[fa]!.layer]!.id}/${feats[fa]!.id}`
            const kb2 = fb < 0 ? "" : `${layers[t.els[fb]!.layer]!.id}/${t.els[fb]!.id}`
            if (ka || kb2) {
              agreeTotal++
              if (ka === kb2) agreeSame++
            }
          }
        }
        pickRows.push({
          pickGzip: gz(pickPacked), pickRaw: pickPacked.length, pickEntries: pr.top.length, pickTruncated: pr.truncated, pickMs,
          unifiedGzip: gz(uniPacked), unifiedRaw: uniPacked.length, unifiedEntries: ur.top.length, unifiedTruncated: ur.truncated, unifiedMs: uniMs,
          drawGzip: gz(drawPacked), drawRaw: drawPacked.length
        })
      })
      const m = (k: string) => +(pickRows.reduce((s, r) => s + r[k]!, 0) / pickRows.length).toFixed(k.endsWith("Ms") ? 2 : 0)
      const summary = {
        stops: n, z, tiles: tiles.length,
        pickClassesFitSlotClasses: classMismatch === 0,
        pickOnly: { gzipBytes: m("pickGzip"), rawBytes: m("pickRaw"), paletteEntries: m("pickEntries"), truncatedPx: m("pickTruncated"), makeMs: m("pickMs") },
        drawOnlyStackPlane: { gzipBytes: m("drawGzip"), rawBytes: m("drawRaw") },
        unified: { gzipBytes: m("unifiedGzip"), rawBytes: m("unifiedRaw"), paletteEntries: m("unifiedEntries"), truncatedPx: m("unifiedTruncated"), makeMs: m("unifiedMs") },
        agreement: { pixelsWithAHit: agreeTotal, same: agreeSame }
      }
      q3pick.push(summary)
      log(JSON.stringify(summary))
    }
  }
}
results.q1 = q1
results.pick = q3pick

// ── when slots explode ───────────────────────────────────────────────────────
step("explosion variants")
{
  const n = 50_000
  const base = demoData(n) as unknown as Readonly<Record<string, ReadonlyArray<P.Feature>>>
  // a synthetic district field (20 values) for the variants that need one
  const data = { ...base, stops: base.stops!.map((f, i) => ({ ...f, properties: { ...f.properties, district: `D${i % 20}` } })) }
  const z = 14
  const c = P.worldPixel(center[0], center[1], z)
  const rows: Array<Record<string, unknown>> = []
  for (const v of variants(layers)) {
    for (const b of [budget, Infinity]) {
      const table = Slots.make(v.layers, data, { budget: b })
      v.layers.forEach((l, li) => (data as any)[l.source!.id].forEach((f: P.Feature) => table.slotOf(li, f.properties)))
      // slots present per 512 px tile at z14, 3×3 around the centre
      const perTile: Array<number> = []
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const x0 = (Math.floor(c.x / P.SIZE) + dx) * P.SIZE, y0 = (Math.floor(c.y / P.SIZE) + dy) * P.SIZE
          const s = new Set<number>()
          v.layers.forEach((l, li) => {
            ;(data as any)[l.source!.id].forEach((f: P.Feature) => {
              const pts: Array<[number, number]> = f.geometry.type === "Point" ? [f.geometry.coordinates] : f.geometry.coordinates
              if (pts.some(([lng, lat]) => {
                const q = P.worldPixel(lng, lat, z)
                return q.x >= x0 && q.x < x0 + P.SIZE && q.y >= y0 && q.y < y0 + P.SIZE
              })) s.add(table.slotOf(li, f.properties))
            })
          })
          perTile.push(s.size)
        }
      }
      const k = Slots.count(table)
      const row = {
        variant: v.name,
        budget: b === Infinity ? "none" : b,
        slots: k.slots,
        classes: k.classes,
        colourResiduals: k.colourResiduals,
        factored: k.factored,
        maxSlotsPerTile: Math.max(...perTile),
        holes: k.holes.map((h) => `${h.layer}.${h.role}: ${h.node} (${h.distinct} values)`),
        holedRoles: [...new Set(table.rows.flatMap((r) => r.holed))]
      }
      rows.push(row)
      log(JSON.stringify(row))
    }
  }
  results.explosion = rows
}

writeFileSync(new URL("./results.json", import.meta.url), JSON.stringify(results, null, 2) + "\n")
log(`wrote slots/results.json in ${((performance.now() - started) / 1000).toFixed(1)} s`)
