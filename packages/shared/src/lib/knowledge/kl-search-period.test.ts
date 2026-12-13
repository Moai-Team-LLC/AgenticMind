// oxlint-disable-next-line import/no-unassigned-import -- side-effect import; must run before settings
import "@agenticmind/shared/lib/knowledge/_test-env"
import type { KnowledgeHit } from "@agenticmind/shared/database/query/knowledge/chunks"
import type { RetrievalScope } from "@agenticmind/shared/database/query/knowledge/retrievable"

import { searchWithPeriod } from "@agenticmind/shared/lib/knowledge/mcp-tools"
import { describe, expect, it } from "vitest"

/**
 * Review of mind-sync#1: Brand OS calls kl_search with `{ q, limit }` only, so
 * the event dates mind-sync stores were never used. A period named in the query
 * now pulls the hits dated inside it to the front; the rest still follow.
 */

const NOW = new Date("2026-12-14T10:00:00.000Z")
const hit = (chunkId: string, score: number): KnowledgeHit => {
  const fields = { chunkId, materialId: `m-${chunkId}`, body: chunkId, score }
  return fields as unknown as KnowledgeHit
}

/** A search over three days of spending: October ranks best, November is dated in range. */
const fakeSearch = () => {
  const scopes: RetrievalScope[] = []
  const search = async (scope: RetrievalScope): Promise<KnowledgeHit[]> => {
    scopes.push(scope)
    return scope.period === undefined
      ? [hit("oct-02", 0.9), hit("nov-13", 0.6), hit("nov-14", 0.5)]
      : [hit("nov-13", 0.6), hit("nov-14", 0.5)]
  }
  return { search, scopes }
}

describe("searchWithPeriod", () => {
  it("a query naming 13–15 November gets the hits dated then first", async () => {
    const f = fakeSearch()
    const hits = await searchWithPeriod(f.search, {}, "траты 13–15 ноября", NOW)
    expect(hits.map((h) => h.chunkId)).toEqual(["nov-13", "nov-14", "oct-02"])
    expect(f.scopes).toEqual([
      {},
      { period: { from: "2026-11-13T00:00:00.000Z", to: "2026-11-15T23:59:59.999Z" } },
    ])
  })

  it("control: a query naming no period searches once, order unchanged", async () => {
    const f = fakeSearch()
    const hits = await searchWithPeriod(f.search, {}, "траты на кофе", NOW)
    expect(hits.map((h) => h.chunkId)).toEqual(["oct-02", "nov-13", "nov-14"])
    expect(f.scopes).toEqual([{}])
  })

  it("a period the caller passed wins: no second search", async () => {
    const f = fakeSearch()
    const scope = { period: { from: "2026-10-01T00:00:00.000Z" } }
    await searchWithPeriod(f.search, scope, "траты 13–15 ноября", NOW)
    expect(f.scopes).toEqual([scope])
  })
})
