import type { Map } from "maplibre-gl"
import type { Network } from "../data.ts"
import type { ThemeName } from "./palettes.ts"

/** What the demo page and the benchmark drive; both versions implement it. */
export interface Controller {
  readonly map: Map
  setData(net: Network): void
  selectRoute(route: string | null): void
  hoverStop(id: string | null): void
  selectStop(id: string | null): void
  setTheme(name: ThemeName): void
  setWide(wide: boolean): void
  onPick(f: (picked: Picked | null) => void): void
}

export interface Picked {
  readonly name: string
  readonly riders: number
  readonly capacity: number
}
