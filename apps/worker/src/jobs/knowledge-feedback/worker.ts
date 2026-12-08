/**
 * Postgres-native scheduler for the Tier-4 compounding sweep. No broker: a
 * daily timer fires at 04:00 UTC, takes a transaction-scoped Postgres advisory
 * lock (so only one instance runs the sweep even in a multi-replica deploy),
 * runs it for each allowed tenant, and reschedules. The lock is released by the
 * transaction's end, never by a separate unlock on another pooled connection.
 */

import { runKnowledgeFeedbackSweep } from "@/jobs/knowledge-feedback/handler"
import { db } from "@/lib/database"
import { resolveSweepTenants, runUnderXactLock } from "@/lib/tenants"

/** Arbitrary fixed key identifying the feedback-sweep advisory lock. */
const ADVISORY_LOCK_KEY = 4_242_042
const DAILY_HOUR_UTC = 4

const msUntilNextRun = (now: Date): number => {
  const next = new Date(now)
  next.setUTCHours(DAILY_HOUR_UTC, 0, 0, 0)
  if (next.getTime() <= now.getTime()) {
    next.setUTCDate(next.getUTCDate() + 1)
  }
  return next.getTime() - now.getTime()
}

/** Runs the sweep iff this instance wins the advisory lock. */
const runGuarded = async (allow: readonly string[]): Promise<void> => {
  const outcome = await runUnderXactLock(db, ADVISORY_LOCK_KEY, async () => {
    const tenants = await resolveSweepTenants(db, allow)
    return runKnowledgeFeedbackSweep(db, tenants)
  })
  if (!outcome.ran) {
    console.log(`[WORKER] ${new Date().toISOString()}: sweep lock held elsewhere — skipping`)
  }
}

/** Starts the daily scheduler for the allowed tenants. Returns a stop handle. */
export const startKnowledgeFeedbackScheduler = (allow: readonly string[]): { stop: () => void } => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const schedule = (): void => {
    const delay = msUntilNextRun(new Date())
    console.log(
      `[WORKER] ${new Date().toISOString()}: next knowledge-feedback sweep in ~${Math.round(delay / 60_000)} min`,
    )
    timer = setTimeout(() => {
      void (async () => {
        try {
          await runGuarded(allow)
        } catch (error: unknown) {
          console.error("[WORKER] knowledge-feedback sweep error:", error)
        } finally {
          schedule()
        }
      })()
    }, delay)
  }
  schedule()
  return {
    stop: () => {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    },
  }
}
