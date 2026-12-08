// oxlint-disable-next-line import/no-unassigned-import -- side-effect import; must run before settings
import "@agenticmind/shared/lib/knowledge/_test-env"
import type { GraphStore } from "@agenticmind/shared/lib/knowledge/graph-store"

import { graphContextFor } from "@agenticmind/shared/lib/knowledge/mcp-tools"
import { describe, expect, it } from "vitest"

/**
 * Graph relations record no material they came from, so a retrieval scope
 * cannot filter them: a scoped kl_ask_global gets no graph context instead of
 * relations from superseded revisions, other knowledge types or other dates.
 */
describe("graph context and the retrieval scope", () => {
  // Never queried here: only whether a provider is wired at all.
  const graph = {} as GraphStore

  it("is wired for an unscoped question, as before 1.12", () => {
    expect(graphContextFor({ graph })).toBeTypeOf("function")
    expect(graphContextFor({ graph }, {})).toBeTypeOf("function")
  })

  it("is left out when mode, source types or a period narrow the question", () => {
    const scoped = {
      mode: graphContextFor({ graph }, { mode: "current" }),
      sourceTypes: graphContextFor({ graph }, { sourceTypes: ["meeting"] }),
      period: graphContextFor({ graph }, { period: { from: "2026-10-01T00:00:00Z" } }),
    }
    expect(scoped).toEqual({ mode: undefined, sourceTypes: undefined, period: undefined })
  })

  it("control: never wired without a graph store", () => {
    expect(graphContextFor({})).toBeUndefined()
  })
})
