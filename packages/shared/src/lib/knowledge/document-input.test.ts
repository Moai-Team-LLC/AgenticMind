// oxlint-disable import/no-unassigned-import
import "./_test-env"
import type { CardInput } from "@agenticmind/shared/database/query/knowledge/cards"

import { resetLlmUsage } from "@agenticmind/shared/lib/observability/llm-usage"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as z from "zod"

import { evaluateAcceptance } from "./acceptance-evaluator"
import { extractCards } from "./cards-extractor"
import { guardFlagsFrom, makeFlagCollector } from "./document-input"
import { extractGraph } from "./graphrag-extractor"
import { completeKnowledgeJson } from "./llm"

// Only the wire is stubbed: the real chat provider builds the HTTP request and
// parses the reply, so the header travels the same path it does in production.
// No module mock — under `bun test` a module mock is process-wide and would leak
// into other test files. The reply satisfies the cards, graph and acceptance
// schemas at once (zod drops the keys it does not know).
const REPLY = { cards: [], entities: [], relations: [], verdicts: [] }
const sent: (string | null)[] = []
let replyFlags: string | undefined

const completion = (): Response =>
  Response.json(
    {
      id: "c1",
      object: "chat.completion",
      created: 0,
      model: "stub",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: JSON.stringify(REPLY) },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    },
    { headers: replyFlags === undefined ? {} : { "x-agw-guard-flags": replyFlags } },
  )

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    sent.push(new Headers(init?.headers).get("x-agw-input"))
    return completion()
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  sent.length = 0
  replyFlags = undefined
  // the usage accumulator is process-wide; leave it as other test files expect it
  resetLlmUsage()
})

describe("document-input: the gateway's flag header", () => {
  it("parses one or several flags, trims, dedupes, and reads absence as none", () => {
    expect(guardFlagsFrom({ "x-agw-guard-flags": "injection" })).toEqual(["injection"])
    expect(guardFlagsFrom({ "x-agw-guard-flags": " injection , pii ,injection," })).toEqual([
      "injection",
      "pii",
    ])
    expect(guardFlagsFrom({ "content-type": "application/json" })).toEqual([])
  })

  it("a collector keeps each flag once across calls", () => {
    const c = makeFlagCollector()
    c.add(["injection"])
    c.add(["injection", "pii"])
    expect(c.flags()).toEqual(["injection", "pii"])
  })
})

describe("completeKnowledgeJson: documentInput", () => {
  const schema = z.object({ cards: z.array(z.unknown()) })

  it("sends the document header and hands the returned flags to the caller", async () => {
    replyFlags = "injection"
    const got: string[][] = []
    const res = await completeKnowledgeJson({
      system: "s",
      user: "u",
      schema,
      documentInput: true,
      onGuardFlags: (f) => {
        got.push(f)
      },
    })
    expect(res.isOk(), res.isErr() ? res.error.message : "").toBe(true)
    expect(sent).toEqual(["document"])
    expect(got).toEqual([["injection"]])
  })

  it("does the same on the prompted-JSON path (non-OpenAI model)", async () => {
    replyFlags = "injection"
    const got: string[][] = []
    const res = await completeKnowledgeJson({
      system: "s",
      user: "u",
      schema,
      model: "google/gemini-2.5-flash",
      documentInput: true,
      onGuardFlags: (f) => {
        got.push(f)
      },
    })
    expect(res.isOk(), res.isErr() ? res.error.message : "").toBe(true)
    expect(sent).toEqual(["document"])
    expect(got).toEqual([["injection"]])
  })

  it("a call that is not a document sends no header (a question stays fully guarded)", async () => {
    const res = await completeKnowledgeJson({ system: "s", user: "u", schema })
    expect(res.isOk(), res.isErr() ? res.error.message : "").toBe(true)
    expect(sent).toEqual([null])
  })

  it("a clean document reports no flags", async () => {
    const got: string[][] = []
    await completeKnowledgeJson({
      system: "s",
      user: "u",
      schema,
      documentInput: true,
      onGuardFlags: (f) => {
        got.push(f)
      },
    })
    expect(sent).toEqual(["document"])
    expect(got).toEqual([])
  })
})

describe("extraction calls declare document input", () => {
  it("card extraction, graph extraction and the acceptance judge each send the header and pass flags up", async () => {
    replyFlags = "injection"
    const flags: string[][] = []
    const collect = (f: string[]): void => {
      flags.push(f)
    }
    const card = {
      kind: "fact",
      subjectValue: "Plan",
      body: "Созвон по вторникам.",
    } as unknown as CardInput

    const cards = await extractCards({ materialTitle: "t", body: "b", onGuardFlags: collect })
    expect(cards.isOk(), cards.isErr() ? cards.error.message : "").toBe(true)
    const graph = await extractGraph({
      materialId: "m",
      materialTitle: "t",
      body: "b",
      onGuardFlags: collect,
    })
    expect(graph.isOk(), graph.isErr() ? graph.error.message : "").toBe(true)
    const judged = await evaluateAcceptance([card], { onGuardFlags: collect })
    expect(judged.isOk(), judged.isErr() ? judged.error.message : "").toBe(true)

    expect(sent).toEqual(["document", "document", "document"])
    expect(flags).toEqual([["injection"], ["injection"], ["injection"]])
  })
})
