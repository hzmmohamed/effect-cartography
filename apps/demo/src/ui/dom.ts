import { highlight } from "./highlight.ts"

type Child = Node | string | null | undefined | false
export const h = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | ((e: Event) => void)> = {},
  ...children: Array<Child | Array<Child>>
): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === "function") el.addEventListener(k.replace(/^on/, ""), v)
    else if (v === true) el.setAttribute(k, "")
    else if (v !== false) el.setAttribute(k, v)
  }
  for (const c of children.flat()) if (c) el.append(c)
  return el
}

export const html = (markup: string) => {
  const t = document.createElement("template")
  t.innerHTML = markup
  return t.content
}

export const code = (src: string, cls = "") => {
  const pre = h("pre", { class: `code ${cls}` })
  pre.innerHTML = highlight(src)
  return pre
}

/** Tabbed source viewer. */
export const files = (tabs: ReadonlyArray<{ name: string; src: string | (() => string); note?: string }>) => {
  const body = h("div", { class: "files-body" })
  const bar = h("div", { class: "files-tabs", role: "tablist" })
  const show = (i: number) => {
    const t = tabs[i]!
    bar.querySelectorAll("button").forEach((b, j) => b.setAttribute("aria-selected", String(i === j)))
    body.replaceChildren(code(typeof t.src === "function" ? t.src() : t.src))
  }
  tabs.forEach((t, i) => bar.append(h("button", { role: "tab", onclick: () => show(i) }, t.name, t.note ? h("small", {}, t.note) : null)))
  const el = h("div", { class: "files" }, bar, body)
  show(0)
  return Object.assign(el, { refresh: () => show([...bar.children].findIndex((b) => b.getAttribute("aria-selected") === "true")) })
}

export const ms = (x: number) => (x < 10 ? x.toFixed(1) : Math.round(x).toString())
