/**
 * Compile each type-test with its `@ts-expect-error` lines removed and record
 * the real tsc messages, so the demo shows errors the compiler actually emits.
 * Writes src/generated/type-errors.json.
 */
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const pkg = new URL("../../../packages/style/", import.meta.url).pathname
const out = new URL("../src/generated/type-errors.json", import.meta.url)
const tmp = mkdtempSync(join(pkg, "type-errors-tmp-"))
const tsc = new URL("../node_modules/.bin/tsc", import.meta.url).pathname

try {
  cpSync(join(pkg, "type-tests"), tmp, { recursive: true })
  writeFileSync(join(tmp, "tsconfig.json"), JSON.stringify({ extends: "../../../tsconfig.base.json", include: ["."] }))
  const files = readdirSync(tmp).filter((f) => f.endsWith(".ts") && f !== "setup.ts")
  const cases = files.map((file) => {
    const lines = readFileSync(join(tmp, file), "utf8").split("\n")
    const expected: Array<string> = []
    const kept = lines.filter((l) => {
      const m = /\/\/ @ts-expect-error\s*(.*)$/.exec(l)
      if (m) expected.push(m[1]!)
      return !m
    })
    writeFileSync(join(tmp, file), kept.join("\n"))
    return { file, title: (kept[0] ?? "").replace(/^\/\/\s*/, ""), code: kept.slice(1).join("\n").trim(), expected }
  })
  let output = ""
  try {
    execFileSync(tsc, ["-p", tmp, "--pretty", "false"], { encoding: "utf8" })
  } catch (e: any) {
    output = String(e.stdout)
  }
  const errors: Array<{ file: string; line: number; head: string; detail: string }> = []
  for (const chunk of output.split(/\n(?=\S)/)) {
    const m = /([\w-]+\.ts)\((\d+),\d+\): error TS\d+: ([\s\S]*)/.exec(chunk)
    if (!m) continue
    const msg = m[3]!.split("\n").map((s) => s.trim()).filter(Boolean)
    errors.push({ file: m[1]!, line: Number(m[2]) - 1, head: msg[0]!, detail: msg[msg.length - 1]! })
  }
  const result = cases.map((c) => ({ ...c, errors: errors.filter((e) => e.file === c.file) }))
  writeFileSync(out, JSON.stringify(result, null, 2))
  for (const c of result) console.log(`${c.file}: ${c.errors.length} error(s)`, c.errors.map((e) => e.detail))
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
