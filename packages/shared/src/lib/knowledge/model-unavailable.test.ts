// oxlint-disable-next-line import/no-unassigned-import -- side-effect import; must run before settings
import "@agenticmind/shared/lib/knowledge/_test-env"
import { completeKnowledge, completeKnowledgeJson } from "@agenticmind/shared/lib/knowledge/llm"
import { isModelUnavailableError } from "@agenticmind/shared/lib/knowledge/model-unavailable"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as z from "zod"

/**
 * A dead judge model (OpenRouter: "no provider serves this model", HTTP 404) was
 * retried ~11 times, about 60 s per answer. A model the endpoint does not serve
 * now fails at once; transient errors keep their retries. The real helpers and
 * the real chat provider run; only the wire (`globalThis.fetch`) is stubbed.
 */

const OPENROUTER_404 = {
  error: { message: "No endpoints found for google/gemini-9-pro.", code: 404 },
}

const completion = (content: string): Response =>
  Response.json({
    id: "c1",
    object: "chat.completion",
    created: 0,
    model: "stub",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  })

/** A reply the provider may retry at once (no 2 s backoff in the test). */
const unavailable = (): Response =>
  Response.json(
    { error: { message: "upstream overloaded" } },
    { status: 503, headers: { "retry-after-ms": "0" } },
  )

let replies: (() => Response)[] = []
let calls = 0

beforeEach(() => {
  calls = 0
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    calls += 1
    const next = replies.shift()
    if (next === undefined) {
      throw new Error("unexpected model call: no reply queued")
    }
    return next()
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  replies = []
})

describe("chat helpers fail fast on a model the endpoint does not serve", () => {
  it("404: exactly one call, then the error (plain completion)", async () => {
    replies = Array.from({ length: 12 }, () => () => Response.json(OPENROUTER_404, { status: 404 }))
    const res = await completeKnowledge({ system: "s", user: "u", model: "google/gemini-9-pro" })
    expect(res.isErr()).toBe(true)
    expect(calls).toBe(1)
  })

  it("404: exactly one call for the JSON judge too", async () => {
    replies = Array.from({ length: 12 }, () => () => Response.json(OPENROUTER_404, { status: 404 }))
    const res = await completeKnowledgeJson({
      system: "s",
      user: "u",
      schema: z.object({ ok: z.boolean() }),
      model: "google/gemini-9-pro",
    })
    expect(res.isErr()).toBe(true)
    expect(calls).toBe(1)
  })

  it("503 is retried and the call succeeds (control: retries still run)", async () => {
    replies = [unavailable, () => completion("fine")]
    const res = await completeKnowledge({ system: "s", user: "u", model: "gpt-4o-mini" })
    expect(res.isOk(), res.isErr() ? res.error.message : "").toBe(true)
    expect(calls).toBe(2)
  })

  it("503 past the provider's own retries is retried by the helper", async () => {
    // The provider tries three times (its maxRetries 2), then the helper's p-retry
    // schedules another attempt after about a second.
    replies = [unavailable, unavailable, unavailable, () => completion("fine")]
    const res = await completeKnowledge({ system: "s", user: "u", model: "gpt-4o-mini" })
    expect(res.isOk(), res.isErr() ? res.error.message : "").toBe(true)
    expect(calls).toBe(4)
  }, 15_000)
})

describe("isModelUnavailableError", () => {
  it.each([
    ["a 404", { statusCode: 404, responseBody: "" }],
    [
      "OpenRouter's no-provider reply on a 400",
      {
        statusCode: 400,
        responseBody: '{"error":{"message":"No allowed providers are available"}}',
      },
    ],
    ["a model-not-found code on a 422", { statusCode: 422, message: "model_not_found" }],
    ["a 404 wrapped by the provider's RetryError", { lastError: { statusCode: 404 } }],
    ["a 404 as the cause", { message: "Failed", cause: { statusCode: 404 } }],
  ])("recognises %s", (_name, error) => {
    expect(isModelUnavailableError(error)).toBe(true)
  })

  it.each([
    ["a 503", { statusCode: 503, responseBody: "No endpoints found" }],
    ["a 429", { statusCode: 429, message: "rate limited" }],
    ["a bad request about something else", { statusCode: 400, message: "max_tokens too large" }],
    ["a network error", new TypeError("fetch failed")],
    ["a string", "404"],
    ["null", null],
  ])("leaves %s retryable", (_name, error) => {
    expect(isModelUnavailableError(error)).toBe(false)
  })
})
