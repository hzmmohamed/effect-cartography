/**
 * A synthetic transit network over Cairo, generated from a seed so every run
 * (and both map versions) sees identical data. No network access needed.
 */
export type Mode = "bus" | "metro" | "microbus"

export interface StopProps {
  readonly id: string
  readonly name: string
  readonly route: string
  readonly riders: number
  readonly capacity: number
  readonly mode: Mode
}

export interface RouteProps {
  readonly id: string
  readonly name: string
  readonly mode: Mode
}

type Pt = readonly [number, number]

export interface Network {
  readonly stops: ReadonlyArray<{ readonly geometry: { type: "Point"; coordinates: Pt }; readonly properties: StopProps }>
  readonly routes: ReadonlyArray<
    { readonly geometry: { type: "LineString"; coordinates: ReadonlyArray<Pt> }; readonly properties: RouteProps }
  >
}

export const center: Pt = [31.2357, 30.0444]
export const routeIds = Array.from({ length: 12 }, (_, i) => `R${i + 1}`)

const modes: ReadonlyArray<Mode> = ["metro", "bus", "bus", "microbus"]
const names = ["Ramses", "Tahrir", "Giza", "Shubra", "Maadi", "Nasr City", "Heliopolis", "Dokki", "Zamalek", "Abbasiya", "Helwan", "Imbaba"]

export const generate = (stopCount: number, seed = 42): Network => {
  let s = seed
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647)
  const routes: Array<Network["routes"][number]> = []
  const stops: Array<Network["stops"][number]> = []
  const perRoute = Math.ceil(stopCount / routeIds.length)

  routeIds.forEach((id, r) => {
    const mode = modes[r % modes.length]!
    const angle = (r / routeIds.length) * Math.PI * 2 + rand() * 0.3
    const coords: Array<Pt> = []
    let [x, y] = [center[0] - Math.cos(angle) * 0.14, center[1] - Math.sin(angle) * 0.1]
    for (let i = 0; i < 40; i++) {
      coords.push([x, y])
      x += Math.cos(angle) * 0.007 + (rand() - 0.5) * 0.004
      y += Math.sin(angle) * 0.005 + (rand() - 0.5) * 0.004
    }
    routes.push({
      geometry: { type: "LineString", coordinates: coords },
      properties: { id, name: `${names[r]} line`, mode }
    })
    for (let k = 0; k < perRoute && stops.length < stopCount; k++) {
      const t = (k / perRoute) * (coords.length - 1)
      const a = coords[Math.floor(t)]!
      const b = coords[Math.min(coords.length - 1, Math.floor(t) + 1)]!
      const f = t - Math.floor(t)
      const jitter = () => (rand() - 0.5) * 0.0015
      const capacity = mode === "metro" ? 2000 : mode === "bus" ? 600 : 150
      stops.push({
        geometry: { type: "Point", coordinates: [a[0] + (b[0] - a[0]) * f + jitter(), a[1] + (b[1] - a[1]) * f + jitter()] },
        properties: {
          id: `${id}-${k}`,
          name: `${names[r]} ${k + 1}`,
          route: id,
          riders: Math.round(rand() * capacity * 1.08),
          capacity,
          mode
        }
      })
    }
  })
  return { stops, routes }
}
