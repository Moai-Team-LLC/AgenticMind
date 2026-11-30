import type { Transaction } from "@agenticmind/shared/database/client"

import { withTenant } from "@agenticmind/shared/database/client"
import { sweepConsolidateBeliefs } from "@agenticmind/shared/lib/knowledge/belief-consolidator"
import { sweepDemoteCards } from "@agenticmind/shared/lib/knowledge/demoter"
import { sweepFeedbackClusters } from "@agenticmind/shared/lib/knowledge/feedback-builder"
import { sweepPromoteClusters } from "@agenticmind/shared/lib/knowledge/feedback-promoter"
import { safeErrorSummary } from "@agenticmind/shared/lib/observability/safe-error"
import { SpanKind, withSpan } from "@agenticmind/shared/lib/observability/trace"
import { knowledgeFeatureSettings } from "@agenticmind/shared/settings/knowledge-feature-settings"

import type { Database } from "@/lib/tenants"

// Re-scan window: each run reconsiders the last 7 days of asks. The builder only
// Touches un-clustered rows and AddMember is idempotent, so re-scanning is cheap
// And self-healing across restarts.
const LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000

export type SweepKind = "builder" | "promoter" | "demoter" | "consolidator"

export type SweepOutcome =
  | { ok: true; scanned: number; detail: string }
  | { ok: false; message: string }

/** One sweep step; it receives a transaction already scoped to one tenant. */
export type SweepStep = { kind: SweepKind; run: (tx: Transaction) => Promise<SweepOutcome> }

export type SweepLogEntry = { tenant: string; kind: SweepKind } & SweepOutcome

const failed = (message: string): SweepOutcome => {
  return { ok: false, message }
}

/**
 * A step's own error, as the sweep libraries return it. Only `type` and `sqlstate` reach
 * the log: `message` is the driver's text, which carries the query parameters and the
 * value Postgres rejected, that is tenant content in a log RLS does not protect.
 */
type StepError = { readonly type: string; readonly sqlstate?: string | undefined }

const failedWith = (error: StepError): SweepOutcome =>
  failed(error.sqlstate === undefined ? error.type : `${error.type} sqlstate=${error.sqlstate}`)

const done = (scanned: number, detail: string): SweepOutcome => {
  return { ok: true, scanned, detail }
}

const builderStep: SweepStep = {
  kind: "builder",
  run: async (tx) => {
    const since = new Date(Date.now() - LOOKBACK_MS)
    const result = await sweepFeedbackClusters({ tx, since })
    return result.match(
      (r) => done(r.scanned, `joined=${r.joined} new=${r.newClusters}`),
      (e) => failedWith(e),
    )
  },
}

const promoterStep: SweepStep = {
  kind: "promoter",
  run: async (tx) => {
    const result = await sweepPromoteClusters({ tx })
    return result.match(
      (r) =>
        done(
          r.judged + r.skipped,
          `promoted=${r.promoted} judged=${r.judged} skipped=${r.skipped}`,
        ),
      (e) => failedWith(e),
    )
  },
}

const demoterStep: SweepStep = {
  kind: "demoter",
  run: async (tx) => {
    const result = await sweepDemoteCards({ tx })
    return result.match(
      (r) => done(r.scanned, `demoted=${r.demoted} skipped=${r.skipped}`),
      (e) => failedWith(e),
    )
  },
}

const consolidatorStep: SweepStep = {
  kind: "consolidator",
  run: async (tx) => {
    const result = await sweepConsolidateBeliefs({ tx })
    return result.match(
      (r) => done(r.scanned, `consolidated=${r.consolidated}`),
      () => failed("consolidation failed"),
    )
  },
}

/** The production steps, in order. Demotion only when KNOWLEDGE_DEMOTION_ENABLED. */
export const defaultSweepSteps = (): SweepStep[] => {
  // Anti-entrenchment brake: demote promoted cards their cluster later turned
  // against. Off by default — only meaningful once the promoter has run.
  const demotion = knowledgeFeatureSettings.KNOWLEDGE_DEMOTION_ENABLED === "true"
  // Memory consolidation last: corroborated private beliefs → shared/collective memory.
  return demotion
    ? [builderStep, promoterStep, demoterStep, consolidatorStep]
    : [builderStep, promoterStep, consolidatorStep]
}

/**
 * Tier-4 feedback loop, once per allowed tenant:
 *   1. builder — group recent asks into clusters by question-embedding cosine.
 *   2. promoter — LLM-judge ready clusters, promote `supported` ones to
 *      kind=resolution knowledge cards.
 *   3. demoter (opt-in) and consolidator.
 * Every step runs in its own `withTenant` transaction, so row-level security
 * scopes what it reads and stamps what it writes; nothing here touches a tenant
 * table outside a tenant. Steps are best-effort: a failed step is logged and
 * its partial work still commits, as before; the next run retries.
 */
export const runKnowledgeFeedbackSweep = async (
  db: Database,
  tenants: readonly string[],
  steps: readonly SweepStep[] = defaultSweepSteps(),
): Promise<SweepLogEntry[]> =>
  // Trace the compounding loop (a no-op until the worker registers an exporter)
  // so the self-improving path is observable alongside the read path.
  withSpan("knowledge.feedback_sweep", SpanKind.CHAIN, async (span) => {
    const at = new Date().toISOString()
    console.log(`[WORKER] ${at}: knowledge feedback sweep starting tenants=${tenants.join(",")}`)
    span.setAttribute("feedback.tenants", tenants.length)
    const log: SweepLogEntry[] = []
    for (const tenant of tenants) {
      for (const step of steps) {
        let outcome: SweepOutcome
        try {
          outcome = await withTenant(db, tenant, async (tx) => step.run(tx))
        } catch (error: unknown) {
          // The class and SQLSTATE only: a thrown DrizzleQueryError's message lists the params.
          outcome = { ok: false, message: safeErrorSummary(error) }
        }
        log.push({ tenant, kind: step.kind, ...outcome })
        if (outcome.ok) {
          console.log(
            `sweep tenant=${tenant} kind=${step.kind} scanned=${outcome.scanned} ${outcome.detail}`,
          )
        } else {
          console.error(`sweep tenant=${tenant} kind=${step.kind} failed: ${outcome.message}`)
        }
      }
    }
    return log
  })
