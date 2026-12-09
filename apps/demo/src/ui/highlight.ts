const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

const KW = /^(import|from|export|const|let|type|interface|return|if|for|of|in|new|as|extends|readonly|typeof|null|true|false|undefined|function|async|await)$/

/** A deliberately tiny TypeScript/JSON highlighter: comments, strings, numbers, keywords. */
export const highlight = (src: string): string => {
  const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)/g
  let out = ""
  let last = 0
  for (const m of src.matchAll(re)) {
    out += esc(src.slice(last, m.index))
    const [t, c, s, n, w] = m
    out += c ? `<span class="t-c">${esc(c)}</span>`
      : s ? `<span class="t-s">${esc(s)}</span>`
      : n ? `<span class="t-n">${n}</span>`
      : w && KW.test(w) ? `<span class="t-k">${w}</span>`
      : w && /^[A-Z]/.test(w) ? `<span class="t-t">${w}</span>`
      : esc(t)
    last = m.index! + t.length
  }
  return out + esc(src.slice(last))
}

export const sloc = (src: string) =>
  src.split("\n").filter((l) => l.trim() && !/^\s*(\/\/|\*|\/\*)/.test(l)).length
