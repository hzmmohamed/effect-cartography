/**
 * Which `Runtime.MapLike` call becomes which maplibre-react-native 11 command,
 * and what has no native counterpart. Plain data, so the demo can show it.
 * Checked against @maplibre/maplibre-react-native 11.5.1 (`lib/typescript`,
 * `android/`, `ios/`), which bundles android SDK 13.6.1 and iOS 6.31.0.
 */

export interface Command {
  readonly call: string
  readonly native: string
  readonly kind: "command" | "prop" | "event" | "gap"
  readonly note: string
}

export const commands: ReadonlyArray<Command> = [
  {
    call: "setPaintProperty / setLayoutProperty",
    native: "<Layer id paint layout> re-render",
    kind: "prop",
    note: "a <Layer> whose id is already in mapStyle adopts that layer (MLRNLayer addToMap) and applies the new values"
  },
  {
    call: "setFilter",
    native: "<Layer id filter> re-render",
    kind: "prop",
    note: "same adoption; MLRNLayer.updateFilter. Re-buckets the source's tiles, as on the web"
  },
  {
    call: "getSource(id).setData",
    native: "<GeoJSONSource id data> re-render",
    kind: "prop",
    note: "adopts the style source by id (MLRNSource); data crosses the bridge as one GeoJSON string per update"
  },
  {
    call: "setFeatureState",
    native: "GeoJSONSourceRef.setFeatureState({ id }, state)",
    kind: "command",
    note: "async (Promise). Needs a top-level feature id: promoteId is web-only, so setData copies it"
  },
  {
    call: "setStyle(spec, { diff, transformStyle })",
    native: "<Map mapStyle={spec}>",
    kind: "prop",
    note: "inline StyleSpecification accepted (MapProps.mapStyle: string | StyleSpecification); no diff option, " +
      "the native side reloads the style, so runtime data must be re-rendered through <GeoJSONSource>"
  },
  {
    call: "getZoom",
    native: "onRegionIsChanging / onRegionDidChange → ViewState.zoom",
    kind: "event",
    note: "MapRef.getZoom() exists but returns a Promise; the adapter caches the last event's zoom"
  },
  {
    call: "setGlobalStateProperty",
    native: "none",
    kind: "gap",
    note: "SDKs parse global-state from android 13.7.1 / iOS 7.0.0 (style-spec v8.json), but v11 bundles 13.6.1 / 6.31.0 " +
      "and exposes no setter. Target.maplibreNative lowers Expr.state to literals instead"
  },
  {
    call: "promoteId",
    native: "none",
    kind: "gap",
    note: "no prop, no native support: Runtime.setData writes the id field to the feature's top-level id"
  },
  {
    call: "addProtocol (custom tile serving)",
    native: "none",
    kind: "gap",
    note: "the SDK fetches tiles itself: serve @stagemap/tiles over HTTP (Server.handler) or ship mbtiles"
  },
  {
    call: "queryRenderedFeatures",
    native: "MapRef.queryRenderedFeatures(point | bounds, { layers, filter })",
    kind: "command",
    note: "async. Overlay layers (status without feature-state) have ids like stop-dots::Hovered: query them too"
  }
]
