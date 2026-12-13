// oxlint-disable-next-line import/no-unassigned-import -- side-effect import; must run before settings
import "@agenticmind/shared/lib/knowledge/_test-env"
import {
  ASK_BUDGET_MS,
  JUDGE_DEADLINE_MARGIN_MS,
  judgeBudgetMs,
  TIER_B_JUDGE_TIMEOUT_MS,
} from "@agenticmind/shared/lib/knowledge/ask"
import { describe, expect, it } from "vitest"

/**
 * Review of #142: the Tier-B judge waited up to 30 s, longer than Brand OS gives
 * the whole kl_ask_global call (25 s: embedding, retrieval, 3–13 s of synthesis
 * and the judge). A hung judge then cut the lane ("brain unavailable") instead
 * of returning an honest `unverified`. The judges now get what is left of the
 * request deadline, minus a margin, capped.
 */

/** Brand OS: BRAIN_TIMEOUTS_MS.kl_ask_global (packages/shared/src/substrate/brain/transport.ts). */
const BRAND_OS_ASK_TIMEOUT_MS = 25_000

describe("judgeBudgetMs", () => {
  const start = 1_000_000

  it("gives the cap when there is time, the rest of the deadline when not", () => {
    const deadline = start + ASK_BUDGET_MS
    expect(judgeBudgetMs(deadline, start + 3000)).toBe(TIER_B_JUDGE_TIMEOUT_MS)
    expect(judgeBudgetMs(deadline, start + 13_000)).toBe(
      ASK_BUDGET_MS - 13_000 - JUDGE_DEADLINE_MARGIN_MS,
    )
    expect(judgeBudgetMs(deadline, start + 19_000)).toBe(0)
    expect(judgeBudgetMs(deadline, start + 60_000)).toBe(0)
    expect(judgeBudgetMs(deadline, start, 50)).toBe(50)
  })

  it("with the default deadline, a hung judge ends before a 25 s client gives up", () => {
    // Synthesis may end at any moment; the judges then end by the deadline minus
    // the margin (or at once, past it).
    for (let synthDone = 0; synthDone <= 30_000; synthDone += 250) {
      const judgesDone = synthDone + judgeBudgetMs(start + ASK_BUDGET_MS, start + synthDone)
      expect(judgesDone, `synthesis done at ${synthDone} ms`).toBeLessThanOrEqual(
        Math.max(synthDone, ASK_BUDGET_MS - JUDGE_DEADLINE_MARGIN_MS),
      )
    }
    expect(TIER_B_JUDGE_TIMEOUT_MS).toBeLessThan(BRAND_OS_ASK_TIMEOUT_MS - 13_000)
    expect(ASK_BUDGET_MS).toBeLessThan(BRAND_OS_ASK_TIMEOUT_MS)
  })
})
