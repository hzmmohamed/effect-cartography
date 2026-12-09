type RGBA = readonly [number, number, number, number]

export const parse = (c: string): RGBA => {
  const s = c.trim()
  if (s.startsWith("#")) {
    const h = s.slice(1)
    const full = h.length <= 4 ? [...h].map((x) => x + x).join("") : h
    const n = (i: number) => parseInt(full.slice(i, i + 2), 16)
    return [n(0), n(2), n(4), full.length === 8 ? n(6) / 255 : 1]
  }
  const m = /^rgba?\(([^)]+)\)$/.exec(s)
  if (m) {
    const [r = 0, g = 0, b = 0, a = 1] = m[1]!.split(/[ ,/]+/).filter(Boolean).map(Number)
    return [r, g, b, a]
  }
  throw new Error(`Unsupported colour for compile-time maths: ${c}`)
}

const hex = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, "0")

export const format = ([r, g, b, a]: RGBA): string =>
  a >= 1 ? `#${hex(r)}${hex(g)}${hex(b)}` : `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${+a.toFixed(3)})`

export const apply = (op: "darken" | "lighten" | "alpha", color: string, amount: number): string => {
  const [r, g, b, a] = parse(color)
  switch (op) {
    case "darken":
      return format([r * (1 - amount), g * (1 - amount), b * (1 - amount), a])
    case "lighten":
      return format([r + (255 - r) * amount, g + (255 - g) * amount, b + (255 - b) * amount, a])
    case "alpha":
      return format([r, g, b, amount])
  }
}
