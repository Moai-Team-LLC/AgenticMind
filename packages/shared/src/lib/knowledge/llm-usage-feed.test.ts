// oxlint-disable import/no-unassigned-import
import "./_test-env"
import { llmUsageSnapshot, resetLlmUsage } from "@agenticmind/shared/lib/observability/llm-usage"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as z from "zod"

import { completeKnowledge, completeKnowledgeJson } from "./llm"

// Only the wire is stubbed: the real completeKnowledge / completeKnowledgeJson and
// the real chat provider run, so this proves the accumulator is fed where the
// per-call usage span is. Not a module mock of `ai`: under `bun test` a module mock
// is process-wide, outlives this file, and replaced `generateText` for every file
// that ran after it (no-ai-module-mock.test.ts keeps it that way).
const usages: { prompt_tokens: number; completion_tokens: number }[] = []

const completion = (usage: { prompt_tokens: number; completion_tokens: number }): Response =>
  Response.json({
    id: "c1",
    object: "chat.completion",
    created: 0,
    model: "stub",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: '{"ok":true}' },
        finish_reason: "stop",
      },
    ],
    usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens },
  })

// The totals are per process, and `bun test` runs every file in one process:
// start from zero, not from what an earlier file's model calls left behind.
beforeEach(() => {
  resetLlmUsage()
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    const next = usages.shift()
    if (next === undefined) {
      throw new Error("unexpected model call: no reply queued")
    }
    return completion(next)
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  usages.length = 0
  resetLlmUsage()
})

describe("llm.ts feeds the per-process usage accumulator", () => {
  it("records a plain completion under its model id", async () => {
    usages.push({ prompt_tokens: 11, completion_tokens: 4 })
    const res = await completeKnowledge({ system: "s", user: "u", model: "gpt-4o-mini" })
    expect(res.isOk(), res.isErr() ? res.error.message : "").toBe(true)
    expect(llmUsageSnapshot()).toEqual({
      "gpt-4o-mini": { calls: 1, inputTokens: 11, outputTokens: 4, callsWithoutUsage: 0 },
    })
  })

  it("records structured (OpenAI) and prompted-JSON (other family) completions", async () => {
    usages.push(
      { prompt_tokens: 20, completion_tokens: 2 },
      { prompt_tokens: 11, completion_tokens: 4 },
    )
    const schema = z.object({ ok: z.boolean() })
    const own = await completeKnowledgeJson({ system: "s", user: "u", schema })
    expect(own.isOk(), own.isErr() ? own.error.message : "").toBe(true)
    const other = await completeKnowledgeJson({
      system: "s",
      user: "u",
      schema,
      model: "google/gemini-2.5-flash",
    })
    expect(other.isOk(), other.isErr() ? other.error.message : "").toBe(true)
    expect(llmUsageSnapshot()).toEqual({
      "gpt-4o": { calls: 1, inputTokens: 20, outputTokens: 2, callsWithoutUsage: 0 },
      "google/gemini-2.5-flash": {
        calls: 1,
        inputTokens: 11,
        outputTokens: 4,
        callsWithoutUsage: 0,
      },
    })
  })
})
