// oxlint-disable import/no-unassigned-import
import "@agenticmind/shared/lib/knowledge/_test-env"
import type { Transaction } from "@agenticmind/shared/database/client"

import { sweepFeedbackClusters } from "@agenticmind/shared/lib/knowledge/feedback-builder"
import { safeErrorSummary, sqlstateOf } from "@agenticmind/shared/lib/observability/safe-error"
import { DrizzleQueryError } from "drizzle-orm"
import { describe, expect, it } from "vitest"

/**
 * What a failed query looks like by the time it reaches a log: drizzle lists the
 * parameters in its message and Postgres quotes the rejected value in its own.
 */
const SECRET = "SECRET tenant note"
const pgError = Object.assign(new Error(`invalid input syntax for type uuid: "${SECRET}"`), {
  code: "22P02",
})
const queryError = new DrizzleQueryError("select $1::uuid", [SECRET], pgError)

describe("safeErrorSummary", () => {
  it("names the class and SQLSTATE of a failed query and nothing it carried", () => {
    expect(queryError.message, "the fixture must carry the params").toContain(SECRET)
    expect(safeErrorSummary(queryError)).toBe("DrizzleQueryError sqlstate=22P02")
  })

  it("finds the SQLSTATE through a wrapped cause", () => {
    const wrapped = new Error(`outer: ${SECRET}`, { cause: queryError })
    expect(sqlstateOf(wrapped)).toBe("22P02")
    expect(safeErrorSummary(wrapped)).toBe("Error sqlstate=22P02")
  })

  it("does not take a five-letter system code for a SQLSTATE", () => {
    const pipe = Object.assign(new Error(`write ${SECRET}`), { code: "EPIPE" })
    expect(sqlstateOf(pipe)).toBeUndefined()
    expect(safeErrorSummary(pipe)).toBe("Error code=EPIPE")
  })

  it("reports a thrown non-error by its type only", () => {
    expect(safeErrorSummary(SECRET)).toBe("string")
    expect(safeErrorSummary({ message: SECRET })).toBe("object")
  })
})

describe("sweep library errors keep the SQLSTATE", () => {
  it("the builder's failure result carries sqlstate next to the driver text", async () => {
    // Any use of the transaction throws the query error, as a failed query would.
    const tx = new Proxy(
      {},
      {
        get: () => {
          throw queryError
        },
      },
    ) as unknown as Transaction
    const result = await sweepFeedbackClusters({ tx, since: new Date(0) })
    expect(result.isErr()).toBe(true)
    const error = result._unsafeUnwrapErr()
    expect(error.type).toBe("builder_error")
    expect(error.sqlstate).toBe("22P02")
  })
})
