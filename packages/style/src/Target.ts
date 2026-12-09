/**
 * What a renderer can do with a style. One stagemap style compiles to several
 * targets; `Compile.compile(style, { target })` lowers whatever the target
 * lacks, and the report says what each lowering costs at runtime.
 *
 * ```ts
 * Compile.compile(style, { target: Target.maplibreGL(6) })                                // global-state, feature-state
 * Compile.compile(style, { target: Target.maplibreNative({ android: "13.4", ios: "6.30" }) }) // no global-state
 * Compile.compile(style, { target: Target.maplibreNativeLegacy })                        // neither
 * ```
 *
 * Capabilities come from minimum versions, so a preset is a version, not a
 * hand-written list of flags. Sources for each minimum are in `support`.
 */

export type Platform = "js" | "android" | "ios"

/** A capability the compiler can lower when it is missing. */
export type Capability = "global-state" | "feature-state" | "promoteId" | "addProtocol"

export interface Target {
  readonly _tag: "Target"
  /** Shown in reports and the demo: `"MapLibre GL JS 6"`, `"MapLibre Native (android 13.4, ios 6.30)"`. */
  readonly name: string
  readonly kind: "web" | "native" | "gpu"
  /** The renderer versions this target must work on. A native target can cover both platforms. */
  readonly versions: Readonly<Partial<Record<Platform, string>>>
  /** True when every platform in `versions` has the capability (and, for state, a runtime API to set it). */
  readonly supports: Readonly<Record<Capability, boolean>>
  /**
   * The `visibleWhen` lowering this target picks when `Compile` isn't told.
   * Both presets pick `"paint"`: see `maplibreNative` for why native does too.
   */
  readonly visibleWhen: "paint" | "filter"
  /** Set on the `gpu` target only: how its data layers are drawn. */
  readonly gpu?: GpuOptions | undefined
}

/**
 * Options of the `gpu` target. Instancing is a runtime choice: one quad
 * instanced per feature halves load on a hardware GPU, but a software
 * renderer (SwiftShader, llvmpipe) runs an instanced draw one instance at a
 * time (hundreds of ms a frame at 50k). `"auto"` decides when the layer gets
 * its WebGL context: instanced on hardware, four vertices a feature otherwise.
 */
export interface GpuOptions {
  /** Default `"auto"`. */
  readonly instanced: boolean | "auto"
  /**
   * What happens to a circle or line layer the gpu compiler can't draw (an
   * unsupported operator above the feature tier, a property it lacks). `false`
   * (default): it stays a MapLibre layer and the report says why. `true`: a
   * `CompileError`, for apps that rely on the gpu path's costs.
   */
  readonly strict: boolean
}

/**
 * Minimum versions per capability and platform. `undefined` means "not on
 * that platform at any version". Every row cites where the number comes from.
 */
export const support: Readonly<
  Record<Capability, { readonly min: Partial<Record<Platform, string>>; readonly source: string }>
> = {
  "global-state": {
    min: { js: "5.6.0", android: "13.7.1", ios: "7.0.0" },
    source: "style-spec 27.2.0 v8.json (expression_name.global-state, $root.state sdk-support); " +
      "maplibre-native#3302 closed as completed in #4516 (2026-09-29). No native setGlobalStateProperty is documented there"
  },
  "feature-state": {
    min: { js: "0.46.0", android: "13.4.0", ios: "6.30.0" },
    source: "js: v8.json. Native: v8.json only links maplibre-native#1698 (still open); a collaborator's comment there " +
      "(2026-10-24) gives android-v13.4.0 (#4219) and ios-v6.30.0 (#4420). " +
      "(maplibre-react-native 11.5 wraps setFeatureState on GeoJSONSource/VectorSource refs)"
  },
  promoteId: {
    min: { js: "0.0.0" },
    source: "v8.json has no sdk-support row for promoteId; maplibre-react-native 11.5.1 has no promoteId prop and its " +
      "android/ios code never reads it, so native needs a top-level feature id"
  },
  addProtocol: {
    min: { js: "0.0.0" },
    source: "GL JS API (maplibregl.addProtocol); native SDKs fetch tiles themselves"
  }
}

/**
 * Operators the compiler can emit, with the first version that parses each
 * (style-spec 27.2.0 v8.json, `expression_name.*.sdk-support["basic functionality"]`).
 * A test checks this table against v8.json, so it can't drift silently.
 * `feature-state` and `global-state` are capabilities above, not listed here.
 */
const basic = { js: "0.41.0", android: "6.0.0", ios: "4.0.0" }
const curves = { js: "0.42.0", android: "6.0.0", ios: "4.0.0" }
export const operators: Readonly<Record<string, Readonly<Record<Platform, string>>>> = {
  ...Object.fromEntries(
    ["+", "-", "*", "/", "min", "max", "==", "!=", ">", "<", ">=", "<=", "!", "all", "any", "coalesce", "concat"]
      .concat(["upcase", "to-string", "get", "zoom", "literal", "match", "case"])
      .map((op) => [op, basic])
  ),
  sqrt: curves,
  interpolate: curves,
  step: curves,
  in: { js: "1.6.0", android: "9.1.0", ios: "5.8.0" }
}

// ── versions ─────────────────────────────────────────────────────────────────

const parts = (v: string) => v.split(".").map((x) => Number.parseInt(x, 10) || 0)

/** `atLeast("13.4", "13.4.0")` is true: missing parts count as zero. */
export const atLeast = (version: string, min: string): boolean => {
  const a = parts(version)
  const b = parts(min)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d !== 0) return d > 0
  }
  return true
}

const has = (versions: Target["versions"], cap: Capability) =>
  Object.entries(versions).every(([p, v]) => {
    const min = support[cap].min[p as Platform]
    return min !== undefined && v !== undefined && atLeast(v, min)
  })

// ── presets ──────────────────────────────────────────────────────────────────

/** MapLibre GL JS at a major version (default 6). Everything stagemap emits is native to it. */
export const maplibreGL = (major = 6): Target => {
  const versions = { js: `${major}.0.0` }
  return {
    _tag: "Target",
    name: `MapLibre GL JS ${major}`,
    kind: "web",
    versions,
    supports: {
      "global-state": has(versions, "global-state"),
      "feature-state": has(versions, "feature-state"),
      promoteId: true,
      addProtocol: true
    },
    visibleWhen: "paint"
  }
}

export interface NativeVersions {
  readonly android?: string
  readonly ios?: string
  /**
   * Whether the binding can change global state at runtime. The SDKs parse
   * `global-state` from android 13.7.1 / ios 7.0.0, but maplibre-react-native
   * 11.5 has no `setGlobalStateProperty`: a style could read state that the
   * app can never change. So it stays lowered unless you say the binding has
   * a setter. Default `false`.
   */
  readonly globalStateSetter?: boolean
}

/**
 * MapLibre Native (Android / iOS SDK) at the given versions; a style must
 * work on every platform listed.
 *
 * `visibleWhen` defaults to `"paint"` here too. Without global-state the
 * paint form becomes `setPaintProperty` with a folded literal: when nothing
 * is selected it folds to the plain opacity (the per-feature `case`
 * disappears), and a change never re-tiles. The `"filter"` form is one
 * `setFilter`, which re-buckets the source's tiles: worth it only for very
 * large sources, as on the web (see the Compare benchmark).
 */
export const maplibreNative = (v: NativeVersions): Target => {
  const versions: Partial<Record<Platform, string>> = {
    ...(v.android ? { android: v.android } : {}),
    ...(v.ios ? { ios: v.ios } : {})
  }
  if (!versions.android && !versions.ios) throw new Error("maplibreNative needs an android or ios version")
  const label = Object.entries(versions).map(([p, x]) => `${p} ${x}`).join(", ")
  return {
    _tag: "Target",
    name: `MapLibre Native (${label})`,
    kind: "native",
    versions,
    supports: {
      "global-state": has(versions, "global-state") && v.globalStateSetter === true,
      "feature-state": has(versions, "feature-state"),
      promoteId: false,
      addProtocol: false
    },
    visibleWhen: "paint"
  }
}

/** What maplibre-react-native 11.5.1 bundles: android SDK 13.6.1, ios 6.31.0 (its gradle.properties / podspec). */
export const maplibreReactNative11 = maplibreNative({ android: "13.6.1", ios: "6.31.0" })

/** An older native SDK without feature-state: status is lowered too. */
export const maplibreNativeLegacy = maplibreNative({ android: "11.8.0", ios: "6.10.0" })

/**
 * stagemap's own renderer for data layers, inside MapLibre GL JS 6: circle and
 * line layers compile to WebGL2 programs drawn as MapLibre custom layers, each
 * dependency tier bound at the rate it changes (see `Gpu.ts`). Everything else
 * (background, symbols, imported JSON, anything the shader compiler can't
 * express) stays a MapLibre layer, so the map keeps its basemap, labels,
 * camera and gestures. Mercator only: a custom layer is skipped on the globe.
 */
export const gpu = (options: Partial<GpuOptions> = {}): Target => {
  const web = maplibreGL(6)
  const instanced = options.instanced ?? "auto"
  return {
    ...web,
    name: `stagemap GPU over MapLibre GL JS 6 (instancing: ${instanced === "auto" ? "auto" : instanced ? "on" : "off"})`,
    kind: "gpu",
    gpu: { instanced, strict: options.strict ?? false }
  }
}

export const isTarget = (u: unknown): u is Target =>
  typeof u === "object" && u !== null && (u as { _tag?: unknown })._tag === "Target"

/**
 * Operators in a compiled spec that some platform of the target can't parse,
 * as `"op (android ≥ x)"`. Unknown operators are reported too.
 */
export const unsupportedOperators = (target: Target, spec: unknown): ReadonlyArray<string> => {
  const out = new Set<string>()
  const visit = (x: unknown): void => {
    if (!Array.isArray(x)) {
      if (x && typeof x === "object") for (const v of Object.values(x)) visit(v)
      return
    }
    const [head, ...rest] = x
    if (typeof head === "string" && looksLikeOp(head)) {
      if (head === "literal") return
      if (head === "global-state" || head === "feature-state") {
        if (!target.supports[head]) out.add(`${head} (lowered away: should not appear)`)
      } else {
        const row = operators[head]
        if (!row) out.add(`${head} (unknown to the target table)`)
        else {
          for (const [p, v] of Object.entries(target.versions)) {
            const min = row[p as Platform]
            if (v && !atLeast(v, min)) out.add(`${head} (${p} ≥ ${min})`)
          }
        }
      }
    }
    for (const v of rest) visit(v)
  }
  visit(spec)
  return [...out].sort()
}

// Expression arrays start with an operator; data arrays (`["literal", [...]]`
// contents, coordinates, fonts) are handled by `literal` or contain no ops.
const looksLikeOp = (s: string) => s in operators || s === "global-state" || s === "feature-state"
