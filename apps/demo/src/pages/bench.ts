import nodeBench from "../generated/bench-node.json"
import { run, type Row } from "../bench/harness.ts"
import { h, ms } from "../ui/dom.ts"

const saved = Object.values(import.meta.glob("../generated/bench-browser.json", { eager: true, import: "default" }))[0] as
  | { generatedAt: string; userAgent: string; rows: Array<Row> }
  | undefined

const interactions = ["Load data", "Filter to one route", "Select a stop", "Hover a stop", "Switch theme"]

/** Paired horizontal bars, raw vs staged, one group per interaction. Linear scale per group. */
const chart = (rows: ReadonlyArray<Row>, n: number) => {
  const pick = (a: string, i: string) => rows.find((r) => r.approach === a && r.stops === n && r.interaction === i)
  return h("div", { class: "chart" },
    h("div", { class: "legend" },
      h("span", { class: "sw sw-raw" }), "MapLibre JSON",
      h("span", { class: "sw sw-staged" }), "stagemap, visibleWhen → paint",
      h("span", { class: "sw sw-staged-filter" }), "stagemap, visibleWhen → filter"),
    ...interactions.map((i) => {
      const r = pick("raw", i)
      const s = pick("staged", i)
      const f = pick("staged-filter", i)
      if (!r || !s) return null
      const max = Math.max(r.medianMs, s.medianMs, f?.medianMs ?? 0, 1)
      const bar = (row: Row, kind: string) =>
        h("div", { class: "bar-row", title: `${kind}: median ${ms(row.medianMs)} ms, p90 ${ms(row.p90Ms)} ms, ${row.samples} samples` },
          h("span", { class: "bar-label" }, kind === "raw" ? "JSON" : kind === "staged" ? "paint" : "filter"),
          h("span", { class: "bar-track" }, h("span", { class: `bar bar-${kind}`, style: `width:${(row.medianMs / max) * 100}%` })),
          h("span", { class: "bar-value" }, `${ms(row.medianMs)} ms`))
      const best = f && f.medianMs < s.medianMs ? f : s
      const ratio = r.medianMs / best.medianMs
      const verdict = ratio >= 1.15 ? `best stagemap ${ratio.toFixed(1)}× faster` : ratio <= 0.87 ? `best stagemap ${(1 / ratio).toFixed(1)}× slower` : "about the same"
      return h("div", { class: "bar-group" },
        h("div", { class: "bar-title" }, i, h("span", { class: "muted" }, ` · ${verdict}`)),
        bar(r, "raw"), bar(s, "staged"), f ? bar(f, "staged-filter") : null)
    }))
}

const table = (rows: ReadonlyArray<Row>) =>
  h("details", {}, h("summary", {}, "All numbers"),
    h("table", { class: "num" },
      h("thead", {}, h("tr", {}, ...["stops", "interaction", "approach", "median ms", "p90 ms", "n"].map((t) => h("th", {}, t)))),
      h("tbody", {}, ...rows.map((r) => h("tr", {}, h("td", {}, r.stops.toLocaleString()), h("td", {}, r.interaction), h("td", {}, r.approach), h("td", {}, ms(r.medianMs)), h("td", {}, ms(r.p90Ms)), h("td", {}, String(r.samples)))))))

const browserResults = (rows: ReadonlyArray<Row>, caption: string) => {
  const counts = [...new Set(rows.map((r) => r.stops))]
  const holder = h("div")
  const sel = h("div", { class: "variants", role: "tablist" })
  const show = (n: number) => {
    sel.querySelectorAll("button").forEach((b) => b.setAttribute("aria-selected", String(b.textContent === `${n.toLocaleString()} stops`)))
    holder.replaceChildren(chart(rows, n))
  }
  counts.forEach((n) => sel.append(h("button", { role: "tab", onclick: () => show(n) }, `${n.toLocaleString()} stops`)))
  show(counts[counts.length - 1]!)
  return h("div", {}, h("p", { class: "muted" }, caption), sel, holder, table(rows))
}

/**
 * Validation cost per tick, one group per payload size, one bar per level. The
 * scale is shared within a group; "for scale" rows show what a raw decode and
 * setData's own copy cost on the same data.
 */
const validationChart = (rows: ReadonlyArray<{ n: number; task: string; meanMs: number; p99Ms: number }>) => {
  const sizes = [...new Set(rows.map((r) => r.n))]
  const fmt = (x: number) => (x < 0.01 ? `${(x * 1000).toFixed(1)} µs` : x < 1 ? `${x.toFixed(2)} ms` : `${x.toFixed(1)} ms`)
  return h("div", { class: "chart" },
    h("div", { class: "legend" },
      h("span", { class: "sw sw-staged" }), "validation level",
      h("span", { class: "sw sw-raw" }), "for scale (not a level)"),
    ...sizes.map((n) => {
      const group = rows.filter((r) => r.n === n)
      const max = Math.max(...group.map((r) => r.meanMs))
      return h("div", { class: "bar-group" },
        h("div", { class: "bar-title" }, `${n.toLocaleString()} vehicles`, h("span", { class: "muted" }, ` · ${((group[0]!.meanMs / 100) * 100).toFixed(1)}% of a 10 Hz tick for Full`)),
        ...group.map((r) => {
          const scale = r.task.startsWith("for scale")
          return h("div", { class: "bar-row bar-row-wide", title: `mean ${fmt(r.meanMs)}, p99 ${fmt(r.p99Ms)}` },
            h("span", { class: "bar-label" }, r.task.replace("for scale: ", "")),
            h("span", { class: "bar-track" }, h("span", { class: `bar ${scale ? "bar-raw" : "bar-staged"}`, style: `width:${(r.meanMs / max) * 100}%` })),
            h("span", { class: "bar-value" }, fmt(r.meanMs)))
        }))
    }))
}

export const benchPage = () => {
  const stage = h("div", { class: "stage" })
  const status = h("span", { class: "muted" })
  const liveOut = h("div")
  const go = async (auto: boolean) => {
    btn.disabled = true
    const stopCounts = auto ? [2_000, 10_000, 50_000] : [2_000, 10_000]
    const rows = await run({ stopCounts, rounds: auto ? 15 : 9, stage, onProgress: (m) => (status.textContent = `Running: ${m}…`) })
    status.textContent = "Done."
    liveOut.replaceChildren(browserResults(rows, `This browser, ${new Date().toLocaleTimeString()}.`))
    ;(window as any).__benchResult = { generatedAt: new Date().toISOString(), userAgent: navigator.userAgent, rows }
    btn.disabled = false
  }
  const btn = h("button", { onclick: () => go(false) }, "Run in this browser")

  const nb = nodeBench
  const root = h("div", { class: "page" },
    h("div", { class: "intro" },
      h("h2", {}, "Benchmarks"),
      h("p", {}, "Two questions: what does the abstraction cost, and what does it save at runtime? Interaction times are measured from the call until MapLibre fires idle (tiles rebuilt and the frame drawn); both versions use zero-length transitions and no label fade. Headless Chromium paints at 60 Hz, so times are quantised to ~16.7 ms frames; “Load data” is a single sample.")),
    h("h3", {}, "What each interaction asks MapLibre to do"),
    h("table", { class: "num" },
      h("thead", {}, h("tr", {}, h("th", {}, "interaction"), h("th", {}, "MapLibre JSON"), h("th", {}, "stagemap"))),
      h("tbody", {}, ...nb.work.map((w: any) => h("tr", {},
        h("td", {}, w.interaction),
        h("td", {}, `${w.raw.calls}`, h("br"), h("small", {}, `${w.raw.retiledSources} source(s) re-tiled${w.raw.total !== undefined ? ` · ${w.raw.total} diff commands` : ""}`)),
        h("td", {}, `${w.staged.calls}`, h("br"), h("small", {}, `${w.staged.retiledSources} source(s) re-tiled${w.staged.total !== undefined ? ` · ${w.staged.total} diff commands` : ""}${w.staged.note ? ` · ${w.staged.note}` : ""}`)))))),
    h("h3", {}, "Time to idle (headless Chromium, recorded)"),
    saved ? browserResults(saved.rows, `Recorded ${new Date(saved.generatedAt).toLocaleString()} with pnpm bench:browser (software WebGL, so absolute numbers are pessimistic; compare the pairs). Recorded at z12, below the labels' minzoom, with fadeDuration: 0 so idle isn't held by the 300 ms label fade.`)
      : h("p", { class: "muted" }, "No recording yet: run pnpm bench:browser."),
    h("h3", {}, "Run it here"),
    h("p", {}, btn, " ", status),
    liveOut,
    stage,
    h("h3", {}, "Cost of the abstraction (Node)"),
    h("table", { class: "num" },
      h("thead", {}, h("tr", {}, ...["task", "mean", "p99"].map((t) => h("th", {}, t)))),
      h("tbody", {}, ...nb.timings.map((t: any) => h("tr", {}, h("td", {}, t.name), h("td", {}, `${t.meanMs < 0.01 ? (t.meanMs * 1000).toFixed(2) + " µs" : t.meanMs.toFixed(3) + " ms"}`), h("td", {}, `${t.p99Ms < 0.01 ? (t.p99Ms * 1000).toFixed(2) + " µs" : t.p99Ms.toFixed(3) + " ms"}`))))),
    h("h3", {}, "Cost of checking live data (Node)"),
    h("p", {}, "One tick of the Validation page's vehicle feed (6 fields, one a 4-way literal union), checked at each level. ",
      "Full costs about 0.2 µs per record, linear in n: 10 ms for 50k, a tenth of a 10 Hz tick, against roughly 700 ms for MapLibre to load the same points. ",
      "Schema.is is no cheaper than decodeUnknownSync here; the levels save time by checking fewer records. HashMatch with a matching hash costs a string comparison; a mismatch costs exactly Full. ",
      "Sampling is linear in the sample (1% of 50k ≈ 0.1 ms), but a sample only catches problems that affect many records."),
    validationChart(nb.validation),
    h("p", { class: "muted" }, `Node ${nb.env.node} · ${nb.env.cpu} · ${new Date(nb.generatedAt).toLocaleString()}. Compiling happens once per style change, not per frame. Source size (non-comment lines): JSON style ${nb.code.raw.style} + wiring ${nb.code.raw.wiring}; stagemap model/kit/style ${nb.code.staged.style} + wiring ${nb.code.staged.wiring}.`))

  return { root, mount: () => { if (new URLSearchParams(location.search).get("bench") === "auto") void go(true) } }
}
