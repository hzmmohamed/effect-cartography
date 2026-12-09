/**
 * The React side of `NativeMap`: render the scene as children of `<Map>`.
 *
 * ```tsx
 * const native = NativeMap.make(compiled.spec)
 * const live = Runtime.attach(native, compiled)
 * const scene = useSyncExternalStore(native.subscribe, () => native.scene)
 *
 * <Map mapStyle={scene.mapStyle} onRegionDidChange={(e) => native.setViewState(e.nativeEvent)}>
 *   <StagemapChildren scene={scene} sourceRef={(id, ref) => …} />
 * </Map>
 * ```
 *
 * This file typechecks against maplibre-react-native's real types; it has
 * never run (no device or simulator in this environment).
 */
import { GeoJSONSource, type GeoJSONSourceRef, Layer } from "@maplibre/maplibre-react-native"
import type { Scene } from "./NativeMap.ts"

export interface ChildrenProps {
  readonly scene: Scene
  /** Collect the source refs for `NativeMap.bind({ source })`. */
  readonly sourceRef: (id: string, ref: GeoJSONSourceRef | null) => void
}

export const StagemapChildren = ({ scene, sourceRef }: ChildrenProps) => (
  <>
    {scene.data.map(({ id, data }) => (
      <GeoJSONSource key={`source:${id}`} id={id} data={data} ref={(ref) => sourceRef(id, ref)} />
    ))}
    {scene.layers.map((spec) => <Layer key={`layer:${spec.id}`} {...spec} />)}
  </>
)
