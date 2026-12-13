import { ANSWER_STATUSES } from "@agenticmind/shared/lib/knowledge/answer-status"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

/**
 * Review of #142: `unverified` reached the contract but not the other places
 * that list the statuses (README, docs/knobs.md, docs/OPERATIONS.md), and Brand
 * OS, reading its own list, showed it like `supported`. Every enumeration of the
 * statuses — a paragraph naming partial, conflicted and needs_review — must name
 * all of ANSWER_STATUSES, so the next status cannot ship half-documented.
 */

const ROOT = join(import.meta.dirname, "../../../../..")
const FILES = [
  "README.md",
  "CONTRACT.md",
  "docs/knobs.md",
  "docs/OPERATIONS.md",
  "apps/server/src/mcp.ts",
]

/** `status` as a whole word: "supported" does not match inside "unsupported". */
const mentions = (text: string, status: string): boolean =>
  new RegExp(`(?<![A-Za-z_])${status}(?![A-Za-z_])`, "u").test(text)

/** Paragraphs (blank-line separated) that enumerate the statuses. */
const enumerations = (text: string): string[] =>
  text
    .split(/\n\s*\n/u)
    .filter((p) => ["partial", "conflicted", "needs_review"].every((s) => mentions(p, s)))

describe("every list of answer statuses names all of them", () => {
  it.each(FILES)("%s", (file) => {
    const found = enumerations(readFileSync(join(ROOT, file), "utf8"))
    expect(found.length, `no status enumeration found in ${file}`).toBeGreaterThan(0)
    for (const paragraph of found) {
      const missing = ANSWER_STATUSES.filter((s) => !mentions(paragraph, s))
      expect(missing, `${file}: ${paragraph.slice(0, 160)}`).toEqual([])
    }
  })

  it("the contract tells clients an unknown status is not verified", () => {
    const contract = readFileSync(join(ROOT, "CONTRACT.md"), "utf8")
    expect(contract).toContain("a value it does not know")
    expect(contract).toContain("never as `supported`")
  })
})
