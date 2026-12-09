import typeErrors from "../generated/type-errors.json"
import { h } from "../ui/dom.ts"
import { highlight } from "../ui/highlight.ts"

/** What the same mistake does in hand-written style JSON. */
const inJSON: Record<string, string> = {
  "exhaustive-status.ts": "A new status falls through to the match fallback: the wrong colour, no error.",
  "wrong-source.ts": "[\"get\", \"name\"] on a stop reads null: the condition is just false, silently.",
  "state-in-filter.ts": "Valid JSON, but every change rebuilds the source's tiles.",
  "bad-values.ts": "\"banana\" is a validation error at runtime; a typo'd field reads null; a number label renders as text. All found by looking.",
  "static-only.ts": "No colour maths in JSON: you precompute each shade by hand, per theme.",
  "anchors.ts": "addLayer(layer, \"lables\") fails at runtime: the layer does not exist.",
  "layout-status.ts": "MapLibre rejects feature-state in layout properties when the style loads."
}

const order = ["exhaustive-status.ts", "wrong-source.ts", "state-in-filter.ts", "layout-status.ts", "bad-values.ts", "anchors.ts", "static-only.ts"]

const short = (msg: string) => (msg.length > 160 ? msg.replace(/ in type '[\s\S]*$/, "") + " …" : msg)

export const typesPage = () => {
  const cases = [...typeErrors].sort((a, b) => order.indexOf(a.file) - order.indexOf(b.file))
  const root = h("div", { class: "page" },
    h("div", { class: "intro" },
      h("h2", {}, "Mistakes the compiler catches"),
      h("p", {}, "Each snippet below is a real file in packages/style/type-tests. The messages are what tsc prints for it, captured by scripts/type-errors.ts. In style JSON, every one of these is a runtime surprise or a silent bug.")),
    ...cases.map((c) => {
      const pre = h("pre", { class: "code" })
      const lines = c.code.split("\n")
      const offset = 1 // error lines count the title comment, which isn't shown
      pre.innerHTML = lines.map((l, i) => {
        const errs = c.errors.filter((e) => e.line - offset === i)
        const body = highlight(l)
        return errs.length
          ? `<span class="err-line">${body}</span>\n${errs.map((e) => `<span class="err-msg">${escape(short(e.detail.startsWith("Type 'P<") || e.detail.length < 30 ? e.head : e.detail))}</span>`).join("\n")}`
          : body
      }).join("\n")
      return h("section", { class: "case" },
        h("h3", {}, c.title),
        pre,
        h("p", { class: "json-note" }, h("strong", {}, "In style JSON: "), inJSON[c.file] ?? ""))
    }))
  return { root, mount: () => {} }
}

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;")
