/** Shared by both versions, so the comparison is about structure, not colours. */
export const light = {
  paper: "#f4f1ea",
  land: "#ebe6db",
  water: "#a9c7e0",
  ink: "#1f2933",
  muted: "#8a94a0",
  accent: "#d9480f",
  warning: "#c92a2a",
  halo: "#ffffff"
} as const

export const dark = {
  paper: "#10141a",
  land: "#161b22",
  water: "#1d3047",
  ink: "#e6edf3",
  muted: "#6e7781",
  accent: "#ff922b",
  warning: "#ff6b6b",
  halo: "#10141a"
} as const

export type ThemeName = "light" | "dark"
export const palettes = { light, dark }
