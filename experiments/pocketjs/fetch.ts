/**
 * Fetches the published PocketJS package (`@pocketjs/framework`, pinned by
 * version and npm integrity hash) into `experiments/pocketjs/.vendor/`.
 *
 * The toys need three things from it, and nothing else:
 *   platforms/web/pocketjs.wasm      the Rust UI core (layout, style, animation, raster)
 *   platforms/web/wasm-ops.js        the JS transport to that core
 *   contracts/spec/spec.ts           the wire formats (style table, tileset, draw list)
 *
 * It is fetched, not installed: the package depends on Babel, Vue, Solid and
 * a second TypeScript, none of which the toys use, and the wasm is a binary we
 * would rather not commit. `.vendor/` is git-ignored.
 *
 *   node experiments/pocketjs/fetch.ts
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

export const VERSION = "0.17.0"
const TARBALL = `https://registry.npmjs.org/@pocketjs/framework/-/framework-${VERSION}.tgz`
const INTEGRITY = "sha512-8im1pWgiVyZZd4rD0TH9cUYhm2rdp38VVv2tWKlbvMRZymyQPYnRmAs0N56NoUqaEDauC4cy9wi6/5mhulBXtQ=="

export const vendor = fileURLToPath(new URL("./.vendor/", import.meta.url))
export const pkg = `${vendor}package/`
const stamp = `${vendor}version`

export const present = (): boolean => existsSync(stamp) && readFileSync(stamp, "utf8") === VERSION

export const ensure = async (): Promise<string> => {
  if (present()) return pkg
  mkdirSync(vendor, { recursive: true })
  console.log(`fetching ${TARBALL}`)
  const response = await fetch(TARBALL, { signal: AbortSignal.timeout(120_000) })
  if (!response.ok) throw new Error(`${TARBALL}: ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  const got = `sha512-${createHash("sha512").update(bytes).digest("base64")}`
  if (got !== INTEGRITY) throw new Error(`integrity mismatch for ${TARBALL}: ${got}`)
  const tarball = `${vendor}framework.tgz`
  writeFileSync(tarball, bytes)
  // Only the files the toys read: 0.9 MB of the 10 MB package.
  execFileSync("tar", [
    "xzf", tarball, "-C", vendor,
    "package/platforms/web/pocketjs.wasm",
    "package/platforms/web/wasm-ops.js",
    "package/platforms/web/generated-ui.js",
    "package/engine/guest-web/src",
    "package/contracts/spec",
    "package/LICENSE",
    "package/package.json"
  ])
  writeFileSync(stamp, VERSION)
  console.log(`PocketJS ${VERSION} → ${pkg} (${(bytes.length / 1e6).toFixed(1)} MB tarball)`)
  return pkg
}

if (import.meta.url === `file://${process.argv[1]}`) await ensure()
