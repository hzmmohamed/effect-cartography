/**
 * Point a compiled style at vector tiles instead of GeoJSON. Each tileset
 * becomes a `vector` source; the layers that drew a source it carries get
 * `source-layer` set to that source's id. Feature ids are promoted from each
 * source's `idField`, so `Status` (feature-state) keeps working.
 */
import type { SourceSpecification } from "@maplibre/maplibre-gl-style-spec"
import type { Compile } from "@stagemap/style"

export interface Tileset {
  /** Tile URL template with `{z}/{x}/{y}`, e.g. `stagemap://stops/{z}/{x}/{y}?tier=prestyled&dataset=10000`. */
  readonly url: string
  /** Source ids whose features are layers of these tiles. */
  readonly layers: ReadonlyArray<string>
  readonly maxzoom?: number
}

export const vectorize = (compiled: Compile.Compiled, tilesets: Readonly<Record<string, Tileset>>): Compile.Compiled => {
  const carriedBy = new Map<string, string>()
  for (const [id, t] of Object.entries(tilesets)) for (const l of t.layers) carriedBy.set(l, id)

  const sources: Record<string, SourceSpecification> = {}
  for (const [id, spec] of Object.entries(compiled.spec.sources)) if (!carriedBy.has(id)) sources[id] = spec
  for (const [id, t] of Object.entries(tilesets)) {
    const promoteId: Record<string, string> = {}
    for (const l of t.layers) {
      const idField = compiled.sources.get(l)?.source.idField
      if (idField) promoteId[l] = idField
    }
    sources[id] = { type: "vector", tiles: [t.url], maxzoom: t.maxzoom ?? 14, promoteId }
  }
  const layers = compiled.spec.layers.map((l) => {
    const src = "source" in l ? (l.source as string | undefined) : undefined
    const tileset = src ? carriedBy.get(src) : undefined
    return tileset ? { ...l, source: tileset, "source-layer": src } as typeof l : l
  })
  return {
    ...compiled,
    spec: { ...compiled.spec, sources, layers },
    // Runtime.restyle carries GeoJSON data over by these ids; tiled sources have none to carry.
    sources: new Map([...compiled.sources].filter(([id]) => !carriedBy.has(id)))
  }
}
