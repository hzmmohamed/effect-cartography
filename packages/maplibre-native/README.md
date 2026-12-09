# @stagemap/maplibre-native

A `Runtime.MapLike` over [maplibre-react-native] 11 (new architecture only), so
`Runtime.attach(map, compiled)` drives MapLibre Native on Android and iOS with
the same `setState` / `setStatus` / `setData` calls as the web.

It typechecks against `@maplibre/maplibre-react-native@11.5.1`'s own types
(installed as a dev dependency for its types only). **It has never run**: there
is no device, simulator or RN toolchain here. The Node tests exercise the
adapter with fake source refs.

```ts
const compiled = Compile.compileSync(style, palette, { target: Target.maplibreReactNative11 })
const native = NativeMap.make(compiled.spec)
const live = Runtime.attach(native, compiled)
// React: see src/Children.tsx
```

## What maps to what

v11 has almost no imperative style API. `MapRef` has camera, query and
snapshot methods; the only style-changing commands are `setFeatureState` on
`GeoJSONSourceRef` / `VectorSourceRef`. Everything else is a prop. A `<Layer id>`
or `<GeoJSONSource id>` whose id already exists in `mapStyle` **adopts** that
layer or source and applies its props (`MLRNLayer.kt` / `MLRNLayer.m`
`addToMap`, `MLRNSource.kt` / `MLRNSource.m`). So `NativeMap` keeps a `Scene`:

| `MapLike` call | maplibre-react-native 11 | |
|---|---|---|
| `setPaintProperty`, `setLayoutProperty`, `setFilter` | re-render `<Layer {...spec}>` (adopts the layer by id) | prop |
| `getSource(id).setData` | re-render `<GeoJSONSource id data>` | prop |
| `setFeatureState` | `GeoJSONSourceRef.setFeatureState({ id }, state)` (async) | command |
| `setStyle` | `<Map mapStyle={spec}>`: inline objects are accepted (`string \| StyleSpecification`) | prop |
| `getZoom` | cached from `onRegionIsChanging` / `onRegionDidChange` (`MapRef.getZoom` is async) | event |
| `setGlobalStateProperty` | none | gap |
| `promoteId` | none | gap |
| `addProtocol` | none: the SDK fetches tiles itself | gap |

The same table is exported as `commands` and shown on the demo's Targets tab.

Scene updates are batched per microtask: one `setState` that issues five
`setPaintProperty` calls becomes one render and one Fabric commit.

## Gaps, and how the compiler covers them

- **No global-state.** The style-spec 27.2.0 table lists `global-state` from
  android 13.7.1 / iOS 7.0.0, but v11.5.1 bundles android 13.6.1 / iOS 6.31.0
  (`android/gradle.properties`, `MapLibreReactNative.podspec`) and has no
  setter. `Target.maplibreNative` therefore folds `Expr.state` into literals,
  and `setState` re-emits only the properties that read the key.
- **Feature state exists** from android 13.4.0 / iOS 6.30.0 (a collaborator's
  comment on maplibre-native#1698, 2026-10-24; the issue is still open). v11.5.1
  wraps it. For older SDKs (`Target.maplibreNativeLegacy`) the compiler splits
  status readers into id-filtered overlay layers.
- **No `promoteId`.** `Runtime.setData` writes the id field to the feature's
  top-level `id`. The TurboModule takes `featureId: string`, so numeric ids
  arrive as strings on the native side.
- **Style-spec types differ.** v11.5.1 types its props with style-spec 26.4.4,
  while stagemap uses 27.2.0. `NativeMap` converts the JSON in one place
  (`toNativeStyle`). The compiled output passes `validateStyleMin` for every
  target.
- **Data crosses the bridge as a string.** `MLRNGeoJSONSource.data` is a
  `string` native prop, so every `setData` serialises the whole collection. The
  overlay lowering for status never calls `setData`, which is why it was
  chosen over writing the status into feature properties.

## Design note: an effect-ui React Native backend

I didn't have effect-ui's source here, so this is a sketch against Fabric's
public model, not effect-ui's API.

effect-ui's RN backend drives Fabric without React: it creates host nodes,
clones them with new props and commits trees. The MapLibre views are ordinary
codegen host components, so they mount like any other:

1. **Mount.** `MLRNMapView` with `mapStyle = JSON.stringify(compiled.spec)`
   (the native prop is a `string`; the React wrapper stringifies objects). Its
   children are one `MLRNGeoJSONSource` per stagemap source (`id`, `data` as a
   string) and one `MLRNLayer` per layer the runtime has touched (`id`,
   `layerType`, `source`, `filter`, `reactStyle`).
2. **Route commands.** `NativeMap.subscribe` gives a `Scene` per microtask. The
   backend diffs it against the last one and clones only the changed
   `MLRNLayer` / `MLRNGeoJSONSource` nodes with new props, in one commit. A
   `setState` on native is then N prop updates in one commit, and nothing
   re-renders.
3. **Prop encoding.** `MLRNLayer.reactStyle` isn't the style-spec `paint`
   object: the React `<Layer>` runs `transformStyle` (`src/utils/StyleValue.ts`)
   and `getNativeFilter`. A React-less backend must reuse those two functions
   (they're plain TS) or port them.
4. **Commands.** `setFeatureState` is a TurboModule call,
   `MLRNGeoJSONSourceModule.setFeatureState(reactTag, featureId, state)`. The
   backend knows each source node's tag, so `bind({ source })` becomes a
   function from source id to a small object that calls the module with that
   tag.
5. **Events.** Subscribe to `onRegionIsChanging` on the `MLRNMapView` node and
   feed `setViewState`, so `Runtime.isVisible` has a synchronous zoom.

In effect-ui terms, `Runtime` is the seam where a `Mount` would sit. The
compiled style is static props, `Live` is a service whose methods enqueue
`Scene` changes, and the backend owns the one commit per tick.

[maplibre-react-native]: https://github.com/maplibre/maplibre-react-native
