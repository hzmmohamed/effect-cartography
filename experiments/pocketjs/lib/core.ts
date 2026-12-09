/**
 * PocketJS's Rust core (layout, style table, animation, software raster),
 * compiled to WebAssembly and shipped in `@pocketjs/framework`, driven in its
 * "harness" mode: no QuickJS guest, no Solid, just the `ui.*` operations the
 * guest would call (`platforms/web/wasm-ops.js`: "Compiler/pixel harnesses can
 * use the same OpContext without booting a guest").
 *
 * The package is fetched at run time (`../fetch.ts`), so nothing here imports
 * it statically: the types below describe the parts the toys use, and were
 * written from `contracts/spec/spec.ts` and `wasm-ops.js` of 0.17.0.
 */

export interface StyleProp {
  readonly prop: number
  /** `f32Bits(x)` for lengths, `abgr(r, g, b, a)` for colours, the ordinal for enums. */
  readonly value: number
}

/** One record of PocketJS's baked style table (`styles.bin`, magic `DCST`). */
export interface StyleRecord {
  base?: Array<StyleProp>
  focus?: Array<StyleProp>
  active?: Array<StyleProp>
  transition?: { mask: number; durMs: number; delayMs: number; easing: number }
}

export interface Spec {
  readonly PROP: Readonly<Record<string, number>>
  readonly NODE_TYPE: { readonly view: number; readonly text: number; readonly image: number }
  readonly ENUMS: Readonly<Record<string, Readonly<Record<string, number>>>>
  readonly BTN: Readonly<Record<string, number>>
  readonly PSM: Readonly<Record<string, number>>
  readonly ANIMATABLE: ReadonlyArray<string>
  readonly STYLE_MAGIC: number
  readonly TILESET_MAGIC: number
  readonly TILESET_VERSION: number
  readonly TILESET_HEADER_SIZE: number
  readonly TILESET_DIR_ENTRY_SIZE: number
  readonly TILESET_ABSENT: number
  readonly TILESET_FLAG_RLE: number
  encodeStyleTable(styles: ReadonlyArray<StyleRecord>): Uint8Array
  decodeStyleTable(bytes: Uint8Array): { styles: Array<StyleRecord> }
  abgr(r: number, g: number, b: number, a?: number): number
  f32Bits(n: number): number
  bitsF32(n: number): number
  packbitsEncode(src: Uint8Array): Uint8Array
  packbitsDecode(src: Uint8Array, expectedLen: number): Uint8Array | null
}

/** The guest-facing operations (`contracts/spec/ui-ops.ts`), the subset used here. */
export interface Ops {
  createNode(type: number): number
  destroyNode(id: number): void
  insertBefore(parent: number, child: number, anchorOr0: number): void
  removeChild(parent: number, child: number): void
  setStyle(id: number, styleId: number): void
  setProp(id: number, propId: number, value: number): void
  loadStyles(bytes: Uint8Array): boolean
  setFocus(idOr0: number): void
  setActive(id: number, active: boolean): void
  hitTest(x: number, y: number): number
  uploadTexture(bytes: Uint8Array, w: number, h: number, psm: number): number
  freeTexture(handle: number): void
  setImage(id: number, texture: number): void
}

export interface Ui {
  readonly ops: Ops
  readonly exports: { readonly memory: WebAssembly.Memory }
  /** One fixed step of the core: 1/60 s of animation, then layout. */
  tick(): void
  /** RGBA8, `width * height * 4`. A view into wasm memory: copy it to keep it. */
  render(): Uint8Array
  /** Hash of the draw list the core built for the last frame. */
  drawHash(): bigint
  dispose(): void
}

export const ROOT = 1

export interface Core {
  readonly spec: Spec
  readonly ui: Ui
  readonly width: number
  readonly height: number
  /** Every op issued through `ops`, by name: the cost of an interaction in calls. */
  readonly calls: Record<string, number>
  readonly ops: Ops
  takeCalls(): Record<string, number>
}

export interface Modules {
  readonly wasm: BufferSource
  readonly spec: Spec
  readonly createWasmUiSync: (wasm: BufferSource, options: { width: number; height: number }) => Ui
}

export const make = (modules: Modules, width: number, height: number): Core => {
  const ui = modules.createWasmUiSync(modules.wasm, { width, height })
  let calls: Record<string, number> = {}
  const raw = ui.ops as unknown as Record<string, (...args: Array<unknown>) => unknown>
  const ops = new Proxy({}, {
    get: (_, name: string) => (...args: Array<unknown>) => {
      calls[name] = (calls[name] ?? 0) + 1
      return raw[name]!(...args)
    }
  }) as Ops
  return {
    spec: modules.spec,
    ui,
    width,
    height,
    ops,
    get calls() {
      return calls
    },
    takeCalls: () => {
      const out = calls
      calls = {}
      return out
    }
  }
}

/** FNV-1a over the framebuffer: the hash PocketJS's sim host records per frame. */
export const fnv1a = (bytes: Uint8Array): number => {
  let h = 0x811c9dc5
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i]!
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}
