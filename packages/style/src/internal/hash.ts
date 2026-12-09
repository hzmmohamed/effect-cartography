/**
 * Content hashes for tapes: two 32-bit FNV-1a passes with different offsets,
 * printed as 16 hex digits. Not cryptographic; it only has to tell "the same
 * data or style" from "a different one" when a tape is replayed.
 */
export const fnv64 = (text: string): string => {
  let a = 0x811c9dc5
  let b = 0x01000193 ^ 0x9e3779b9
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul(b ^ c, 0x01000193) ^ (b >>> 13)
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0")
}
