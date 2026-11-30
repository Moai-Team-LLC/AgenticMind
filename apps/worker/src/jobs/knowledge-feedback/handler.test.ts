// oxlint-disable import/no-unassigned-import
import "@agenticmind/shared/lib/knowledge/_test-env"
import type { Transaction } from "@agenticmind/shared/database/client"

import { DrizzleQueryError } from "drizzle-orm"
import { describe, expect, it } from "vitest"

import { defaultSweepSteps } from "./handler"

/**
 * A failed sweep step is logged by the worker, and worker logs are outside
 * row-level security. The step outcome must name the failure without the query
 * parameters drizzle puts into its message or the value Postgres quotes in its own.
 * The thrown-error path through runKnowledgeFeedbackSweep is covered against a live
 * database in lib/tenants.test.ts.
 */
const SECRET = "SECRET tenant note"
const pgError = Object.assign(new Error(`invalid input syntax for type uuid: "${SECRET}"`), {
  code: "22P02",
})
const queryError = new DrizzleQueryError("select $1::uuid", [SECRET], pgError)

// Any use of the transaction throws the query error, as a failed query would.
const failingTx = new Proxy(
  {},
  {
    get: () => {
      throw queryError
    },
  },
) as unknown as Transaction

describe("sweep step failures", () => {
  it("builder and promoter report their error type and SQLSTATE, never the params", async () => {
    const steps = defaultSweepSteps().filter((s) => s.kind === "builder" || s.kind === "promoter")
    expect(steps.map((s) => s.kind)).toEqual(["builder", "promoter"])
    const outcomes = await Promise.all(steps.map(async (s) => s.run(failingTx)))
    for (const outcome of outcomes) {
      expect(outcome.ok).toBe(false)
      expect(JSON.stringify(outcome)).not.toContain(SECRET)
    }
    expect(outcomes[0]).toEqual({ ok: false, message: "builder_error sqlstate=22P02" })
    expect(outcomes[1]).toEqual({ ok: false, message: "promoter_error sqlstate=22P02" })
  })
})
