import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

/**
 * `bun test` runs every test file in one process, and a module mock there
 * (`vi.mock` / `mock.module`) is process-wide: it is not undone when its file
 * ends. A file that replaced the `ai` package therefore replaced `generateText`
 * for every file that ran after it, so whether another file saw the real model
 * call depended on file order — alphabetical on macOS, directory order on the
 * Linux CI runner. Tests that need the model stub `globalThis.fetch` with
 * `vi.spyOn` instead (restored after each test), as llm-usage-feed.test.ts and
 * document-input.test.ts do.
 */

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url))
const SKIP = new Set(["node_modules", ".git", "dist", ".turbo", "coverage"])

const testFiles = (dir: string): string[] => {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) {
      continue
    }
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...testFiles(path))
    } else if (/\.test\.tsx?$/u.test(entry.name)) {
      out.push(path)
    }
  }
  return out
}

// The module name is interpolated so this file's own source does not match.
const AI = "ai"
const AI_MODULE_MOCK = new RegExp(String.raw`(?:vi\.mock|mock\.module)\(\s*["']${AI}["']`, "u")

describe("no test file mocks the `ai` module (bun module mocks are process-wide)", () => {
  it("scans the repository's test files and finds none", () => {
    const files = testFiles(ROOT)
    const scanned = files.map((f) => f.slice(ROOT.length))
    // control: the scan sees this very file and its neighbours, not an empty tree
    expect(scanned.length, `scanned from ${ROOT}`).toBeGreaterThan(1)
    expect(
      scanned.some((f) => f.endsWith("no-ai-module-mock.test.ts")),
      scanned.join(", "),
    ).toBe(true)

    const offenders = files
      .filter((f) => AI_MODULE_MOCK.test(readFileSync(f, "utf8")))
      .map((f) => f.slice(ROOT.length))
    expect(offenders, `files that mock "ai": ${offenders.join(", ")}`).toEqual([])
  })

  it("the pattern recognises both spellings of the mock (control)", () => {
    // assembled at run time, like the pattern, so the scan does not flag this file
    const dq = String.fromCodePoint(34)
    const sq = String.fromCodePoint(39)
    expect(AI_MODULE_MOCK.test(`vi.mock(${dq}${AI}${dq}, () => ({}))`)).toBe(true)
    expect(AI_MODULE_MOCK.test(`mock.module(${sq}${AI}${sq}, () => ({}))`)).toBe(true)
    expect(AI_MODULE_MOCK.test(`vi.mock(${dq}./${AI}-helpers${dq})`)).toBe(false)
  })
})
