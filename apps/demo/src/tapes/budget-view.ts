// The budget section of the Tapes page: the demo style's cost report against a
// web budget and a handheld budget, and the zoom error between drawn levels.
import { Budget, ZoomError } from "@stagemap/style"
import { transit } from "../examples/staged/style.ts"
import { h } from "../ui/dom.ts"
import { budgetReport, budgets, network } from "./session.ts"

const badge = (s: Budget.Status) => h("span", { class: `badge badge-${s}` }, s)

const totals = (r: Budget.Report) =>
  h("table", { class: "budget-table", "data-budget": r.budget.model },
    h("thead", {}, h("tr", {}, h("th", {}, "limit"), h("th", {}, ""), h("th", {}, "estimate vs limit, and why"))),
    h("tbody", {}, ...r.checks.map((c) => h("tr", { "data-status": c.status }, h("td", {}, h("code", {}, c.limit)), h("td", {}, badge(c.status)), h("td", {}, c.reason)))))

const perLayer = (r: Budget.Report) =>
  h("table", { class: "budget-table" },
    h("thead", {}, h("tr", {}, h("th", {}, "layer"), h("th", {}, "features"), h("th", {}, "estimate"), h("th", {}, ""))),
    h("tbody", {}, ...r.layers.map((l) =>
      h("tr", {},
        h("td", {}, h("code", {}, l.id)),
        h("td", {}, l.features.toLocaleString("en")),
        h("td", {}, Object.entries(l.estimate).map(([k, v]) => `${k} ${Math.round(v as number).toLocaleString("en")}`).join(" · ")),
        h("td", {}, badge(l.status), l.checks.filter((c) => c.status === "over").map((c) => h("small", {}, ` ${c.limit}`)))))))

const interactions = (r: Budget.Report) =>
  h("ul", { class: "muted" }, ...r.interactions.map((i) =>
    h("li", {}, h("code", {}, i.name), ` → ${i.ops.toLocaleString("en")} op(s)${i.ms !== undefined ? `, ~${i.ms.toFixed(0)} ms` : ""}: ${i.how}`)))

const column = (title: string, note: string, r: Budget.Report) =>
  h("section", { class: "pane" },
    h("header", {}, h("h3", {}, title, " ", badge(r.status)), h("p", {}, note)),
    totals(r),
    h("details", {}, h("summary", {}, "per layer"), perLayer(r)),
    h("details", {}, h("summary", {}, "per interaction"), interactions(r)))

const pct = (x: number) => `${(x * 100).toFixed(0)}%`

/** Worst error per property, at whole levels and at half-levels. */
const zoomTable = () => {
  const sample = network(600)
  const features = { stops: sample.stops[0]!.properties, routes: sample.routes[0]!.properties }
  const whole = ZoomError.compute(transit, { levels: [10, 16], step: 1, features })
  const half = ZoomError.compute(transit, { levels: [10, 16], step: 0.5, features })
  const hold = ZoomError.compute(transit, { levels: [10, 16], step: 1, mode: "hold", features })
  return h("table", { class: "budget-table", "data-zoom": "" },
    h("thead", {}, h("tr", {}, ...["property", "z10", "z11", "z12", "z13", "z14", "z15", "whole levels, scaled", "half-levels, scaled", "whole levels, held"].map((t) => h("th", {}, t)))),
    h("tbody", {}, ...whole.map((w, i) =>
      h("tr", {},
        h("td", {}, h("code", {}, `${w.layer}.${w.property}`)),
        ...w.levels.map((l) => h("td", {}, pct(l.worst))),
        h("td", {}, h("strong", {}, pct(w.worst))),
        h("td", {}, pct(half[i]!.worst)),
        h("td", {}, pct(hold[i]!.worst))))))
}

export const budgetView = () => {
  const web = budgetReport(budgets.web, 50_000)
  const small = budgetReport(budgets.web, 2_000)
  const handheld = budgetReport(budgets.handheld, 600)
  return h("div", { class: "budget-view" },
    h("p", { class: "muted" },
      h("code", {}, "Compile.compile(style, { budget, hints })"),
      " adds a budget section to the cost report: estimates per layer and in total, from explicit formulas over the compiled style and data-size hints, each limit labelled pass or over. The formulas, and the measurements each was fitted on or checked against, are listed below the tables."),
    h("div", { class: "targets" },
      column(budgets.web.name, `MapLibre model, 50,000 stops. ${budgets.web.source}.`, web),
      column(`${budgets.web.name}, 2,000 stops`, "The same budget at the size the Compare page starts with.", small),
      column(budgets.handheld.name, `Node-tree model (PocketJS), 600 stops. ${budgets.handheld.source}.`, handheld)),
    h("h3", {}, "Zoom error between drawn levels"),
    h("p", { class: "muted" },
      "A renderer that draws discrete levels and scales between them shows v(level) · 2^(z − level) instead of v(z). Worst relative error per level over [L, L + 1], for the demo style's sizes; PocketJS toy 1 sampled 56–62% at z12.95. Half-levels cut it; holding sizes between levels (no scaling) errs the other way."),
    zoomTable(),
    h("h3", {}, "Formulas"),
    h("table", { class: "budget-table" },
      h("thead", {}, h("tr", {}, h("th", {}, "quantity"), h("th", {}, "model"), h("th", {}, "formula"), h("th", {}, "checked against"))),
      h("tbody", {}, ...Budget.formulas.map((f) => h("tr", {}, h("td", {}, h("code", {}, f.quantity)), h("td", {}, f.model), h("td", {}, f.formula), h("td", {}, f.checked))))))
}
