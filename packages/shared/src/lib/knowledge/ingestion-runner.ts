/**
 * Background ingestion runner (contract 1.12.0). Claims jobs with a lease and
 * carries each through its stages:
 *
 *   index  — sanitize, chunk, embed (no transaction), then persist the passages
 *            and mark the material embedded (short transaction)  → text_ready
 *   cards  — extract cards (no transaction), then persist them
 *   graph  — extract entities/relations (no transaction), then persist them
 *   done   — status ready; the text is dropped from the job
 *
 * Model calls never run inside a transaction. Every database step runs inside
 * `withTenant(job.tenantId)`, so the job's tenant — fixed when it was created —
 * scopes every read and write, the job's own bookkeeping (claim, heartbeat,
 * stage, retry, failure) included. Jobs are claimed one allowed tenant at a time
 * (`tenants`, the worker's WORKER_TENANTS ∩ active tenants): nothing runs
 * outside a tenant, so the runner works under the multi-tenant runtime login,
 * which owns no table and has an empty default tenant. The lease is extended by a heartbeat while a
 * stage runs; a crashed worker's lease expires and another worker resumes from
 * the job's stage (each stage is idempotent: passages and cards are replaced).
 * A retryable failure waits with exponential backoff and jitter; after
 * `max_attempts` claims the job fails with a safe error code and message.
 */

import type { Database, Transaction } from "@agenticmind/shared/database/client"
import type {
  IngestionCoverage,
  IngestionStage,
} from "@agenticmind/shared/database/query/knowledge/ingestion-jobs"
import type { IngestionJobSelect } from "@agenticmind/shared/database/schema"
import type { extractCards } from "@agenticmind/shared/lib/knowledge/cards-extractor"
import type { DialogueSegment } from "@agenticmind/shared/lib/knowledge/chunker"
import type { GraphStore } from "@agenticmind/shared/lib/knowledge/graph-store"
import type { IngestionStatus } from "@agenticmind/shared/lib/knowledge/source-contract"

import { withTenant } from "@agenticmind/shared/database/client"
import {
  advanceIngestionJob,
  claimIngestionJobs,
  failIngestionJob,
  heartbeatIngestionJob,
  scheduleIngestionRetry,
} from "@agenticmind/shared/database/query/knowledge/ingestion-jobs"
import {
  getMaterial,
  updateMaterialStatus,
} from "@agenticmind/shared/database/query/knowledge/materials"
import {
  bumpCorpusRevision,
  getRevision,
  getSource,
  purgeRetractedSource,
  recordSourceEvent,
  scrubRetractedSource,
  switchCurrentRevision,
} from "@agenticmind/shared/database/query/knowledge/sources"
import {
  recordDocumentGuardFlags,
  recordDocumentGuardFlagSets,
} from "@agenticmind/shared/lib/knowledge/document-guard-flags"
import { makeFlagCollector } from "@agenticmind/shared/lib/knowledge/document-input"
import { extractGraph } from "@agenticmind/shared/lib/knowledge/graphrag-extractor"
import { createPostgresGraphStore } from "@agenticmind/shared/lib/knowledge/graphrag-postgres"
import {
  computeCardItems,
  EMPTY_BODY_PREFIX,
  persistCardItems,
  persistChunkItems,
  prepareChunkItems,
  prepareDialogueChunkItems,
} from "@agenticmind/shared/lib/knowledge/indexer"
import { embedKnowledgeBatch } from "@agenticmind/shared/lib/knowledge/llm"
import { sanitizeForText } from "@agenticmind/shared/lib/knowledge/sanitize"
import { safeErrorSummary, sqlstateOf } from "@agenticmind/shared/lib/observability/safe-error"

/** What a job's payload carries (set when the job is created). */
export type IngestionPayload = {
  title: string
  text: string
  cardsEnabled?: boolean
  acceptanceEvaluator?: boolean
  graphragEnabled?: boolean
}

export type IngestionRunnerDeps = {
  db: Database
  /** Unique per worker process; the lease owner. */
  workerId: string
  /**
   * The tenants whose jobs this runner may claim — fixed, or resolved on each
   * tick (the worker passes WORKER_TENANTS ∩ tenants with an active token).
   */
  tenants: readonly string[] | (() => Promise<readonly string[]>)
  leaseSeconds?: number
  heartbeatMs?: number
  /** Overrides for tests; default to the real embedder / extractors / graph store. */
  embed?: typeof embedKnowledgeBatch
  extractCards?: typeof extractCards
  extractGraph?: typeof extractGraph
  graphStoreFor?: (tx: Parameters<typeof createPostgresGraphStore>[0]) => GraphStore
  /** Jitter source in [0, 1); Math.random by default. */
  random?: () => number
}

export const DEFAULT_LEASE_SECONDS = 120
export const DEFAULT_HEARTBEAT_MS = 30_000
const RETRY_BASE_SECONDS = 30
const RETRY_CAP_SECONDS = 3600

/** Safe, client-facing descriptions per error code — never a stack trace. */
export const INGESTION_ERROR_MESSAGES: Record<string, string> = {
  empty_content: "The text is empty after cleaning; there is nothing to index.",
  material_missing: "The material this job indexes no longer exists.",
  embedding_failed: "Embedding the text failed.",
  cards_failed: "Extracting knowledge cards failed; the passages are searchable.",
  graph_failed: "Extracting the knowledge graph failed; the passages are searchable.",
  attempts_exhausted: "The job was interrupted too many times.",
  invalid_content:
    "The content holds a value the index cannot store (out of range or malformed); " +
    "retrying the same content will not help.",
  internal: "Indexing failed on an unexpected error.",
}

/** Runs `fn` in a transaction carrying the job's tenant (GUC + app role). */
const inJobTenant = async <T>(
  deps: IngestionRunnerDeps,
  job: IngestionJobSelect,
  fn: (tx: Transaction) => Promise<T>,
): Promise<T> => withTenant(deps.db, job.tenantId, fn)

class StageError extends Error {
  override readonly name = "StageError"
  readonly code: string
  readonly retryable: boolean
  constructor(code: string, retryable: boolean, detail: string) {
    super(detail)
    this.code = code
    this.retryable = retryable
  }
}

/** Exponential backoff with ±20% jitter, capped at an hour. `attempt` ≥ 1. */
export const retryDelaySeconds = (attempt: number, random: () => number = Math.random): number => {
  const base = Math.min(RETRY_CAP_SECONDS, RETRY_BASE_SECONDS * 2 ** Math.max(0, attempt - 1))
  return Math.max(1, Math.round(base * (0.8 + 0.4 * random())))
}

const nextStage = (stage: IngestionStage, payload: IngestionPayload): IngestionStage => {
  if (stage === "index" && payload.cardsEnabled === true) {
    return "cards"
  }
  if ((stage === "index" || stage === "cards") && payload.graphragEnabled === true) {
    return "graph"
  }
  return "done"
}

const statusAfter = (stage: IngestionStage): IngestionStatus =>
  stage === "done" ? "ready" : "text_ready"

const readPayload = (job: IngestionJobSelect): IngestionPayload => {
  const p = (job.payload ?? {}) as Partial<IngestionPayload>
  return {
    title: typeof p.title === "string" ? p.title : "",
    text: typeof p.text === "string" ? p.text : "",
    cardsEnabled: p.cardsEnabled === true,
    acceptanceEvaluator: p.acceptanceEvaluator === true,
    graphragEnabled: p.graphragEnabled === true,
  }
}

type LoadedMaterial = { id: string; title: string; ftsConfig: string }

const loadMaterial = async (deps: IngestionRunnerDeps, job: IngestionJobSelect) => {
  if (job.materialId === null) {
    throw new StageError("material_missing", false, "job has no material")
  }
  const materialId = job.materialId
  const found = await withTenant(deps.db, job.tenantId, async (tx) =>
    getMaterial({ tx, id: materialId }),
  )
  if (found.isErr()) {
    throw new StageError("internal", true, found.error.message)
  }
  if (found.value === null) {
    throw new StageError("material_missing", false, `material ${materialId} not found`)
  }
  const m = found.value
  return { id: m.id, title: m.title, ftsConfig: m.ftsConfig } satisfies LoadedMaterial
}

/** A source revision's stored text; a plain ingest carries its text in the payload. */
const loadText = async (
  deps: IngestionRunnerDeps,
  job: IngestionJobSelect,
  payload: IngestionPayload,
): Promise<{ text: string; revisionNo: number | null; segments: DialogueSegment[] | null }> => {
  if (job.revisionId === null) {
    return { text: payload.text, revisionNo: null, segments: null }
  }
  const revisionId = job.revisionId
  const found = await withTenant(deps.db, job.tenantId, async (tx) =>
    getRevision({ tx, id: revisionId }),
  )
  if (found.isErr()) {
    throw new StageError("internal", true, found.error.message)
  }
  if (found.value === null) {
    throw new StageError("material_missing", false, `revision ${revisionId} not found`)
  }
  const segments = Array.isArray(found.value.segments)
    ? (found.value.segments as DialogueSegment[])
    : null
  return { text: found.value.contentText, revisionNo: found.value.revisionNo, segments }
}

type StageOutcome = {
  coverage?: IngestionCoverage
  superseded?: boolean
  retracted?: boolean
  /** A stage that finished with part of its work missing (said on the job). */
  partial?: { code: string; message: string }
}

/** Runs one stage. */
const runStage = async (
  deps: IngestionRunnerDeps,
  job: IngestionJobSelect,
  stage: IngestionStage,
  payload: IngestionPayload,
  material: LoadedMaterial,
  revisionNo: number | null,
  segments: DialogueSegment[] | null,
): Promise<StageOutcome> => {
  if (stage === "index") {
    let prepared: Awaited<ReturnType<typeof prepareChunkItems>>
    try {
      prepared =
        segments === null
          ? await prepareChunkItems(payload.text, deps.embed ?? embedKnowledgeBatch)
          : await prepareDialogueChunkItems(segments, deps.embed ?? embedKnowledgeBatch)
    } catch (error) {
      const message = String((error as { message?: unknown }).message ?? error)
      if (message.startsWith(EMPTY_BODY_PREFIX)) {
        await withTenant(deps.db, job.tenantId, async (tx) =>
          updateMaterialStatus({
            tx,
            id: material.id,
            status: "failed",
            errorMessage: message.slice(EMPTY_BODY_PREFIX.length).trim(),
          }),
        )
        throw new StageError("empty_content", false, message)
      }
      throw new StageError("embedding_failed", true, message)
    }
    // Passages and the current-revision pointer move together: a source never
    // points at a revision whose passages are not searchable yet.
    const switched = await withTenant(deps.db, job.tenantId, async (tx) => {
      await persistChunkItems(tx, material, prepared.items)
      if (job.sourceId === null || job.revisionId === null || revisionNo === null) {
        return true
      }
      const res = await switchCurrentRevision({
        tx,
        sourceId: job.sourceId,
        revisionId: job.revisionId,
        revisionNo,
      })
      if (res.isErr()) {
        throw new StageError("internal", true, res.error.message)
      }
      if (res.value) {
        // What answers changed: the corpus revision moves with the pointer, atomically.
        const bumped = await bumpCorpusRevision({ tx })
        if (bumped.isErr()) {
          throw new StageError("internal", true, bumped.error.message)
        }
        return "switched" as const
      }
      const source = await getSource({ tx, id: job.sourceId })
      return source.isOk() && source.value?.tombstonedAt !== null
        ? ("retracted" as const)
        : ("superseded" as const)
    })
    if (switched === true || switched === "switched") {
      return {}
    }
    return switched === "retracted" ? { retracted: true } : { superseded: true }
  }

  if (stage === "cards") {
    const body = sanitizeForText(payload.text).trim()
    const totalChars = Array.from(body).length
    // Each model call already retries transient errors (p-retry in llm.ts), so a
    // window that still fails will fail again (a guard refusal, an unreadable
    // answer): keep what the other windows found and say what is missing
    // (cards_partial). Only an attempt where no window succeeded is retried.
    const computed = await computeCardItems({
      material,
      body,
      cardsEnabled: payload.cardsEnabled,
      acceptanceEvaluator: payload.acceptanceEvaluator,
      extract: deps.extractCards,
      embed: deps.embed,
      acceptPartial: true,
    })
    if (!computed.ok) {
      // The attempt is retried, but what the gateway flagged on it is a fact now.
      await withTenant(deps.db, job.tenantId, async (tx) =>
        recordDocumentGuardFlagSets({
          tx,
          materialId: material.id,
          body,
          sets: computed.guardFlags ?? [],
        }),
      )
      throw new StageError("cards_failed", true, computed.reason)
    }
    await withTenant(deps.db, job.tenantId, async (tx) =>
      persistCardItems(tx, material, computed.items, { body, sets: computed.guardFlags }),
    )
    const coverage = computed.coverage ?? {
      processedChars: totalChars,
      totalChars,
      windows: 0,
      failedWindows: 0,
    }
    return coverage.failedWindows > 0
      ? {
          coverage,
          partial: {
            code: "cards_partial",
            message: `${coverage.failedWindows} of ${coverage.windows} part(s) of the text could not be read for cards; the passages are searchable.`,
          },
        }
      : { coverage }
  }

  if (stage === "graph") {
    const extract = deps.extractGraph ?? extractGraph
    const graphFlags = makeFlagCollector()
    const g = await extract({
      materialId: material.id,
      materialTitle: material.title,
      body: payload.text,
      onGuardFlags: graphFlags.add,
    })
    if (g.isErr()) {
      throw new StageError("graph_failed", true, g.error.message)
    }
    const storeFor = deps.graphStoreFor ?? createPostgresGraphStore
    await withTenant(deps.db, job.tenantId, async (tx) => {
      await recordDocumentGuardFlags({
        tx,
        materialId: material.id,
        tool: "graphrag_extract",
        body: payload.text,
        flags: graphFlags.flags(),
      })
      const up = await storeFor(tx).upsertExtraction(g.value)
      if (up.isErr()) {
        throw new StageError("graph_failed", true, up.error.message)
      }
    })
    return {}
  }
  return {}
}

/** A Postgres data exception (SQLSTATE class 22) anywhere on the error's cause chain. */
const isDataException = (error: unknown): boolean => sqlstateOf(error)?.startsWith("22") === true

const settleFailure = async (
  deps: IngestionRunnerDeps,
  job: IngestionJobSelect,
  error: unknown,
): Promise<void> => {
  const stageError =
    error instanceof StageError
      ? error
      : new StageError(
          // SQLSTATE class 22 (data exception: out of range, wrong vector size, bad
          // encoding) fails the same way on every attempt with the same content.
          isDataException(error) ? "invalid_content" : "internal",
          !isDataException(error),
          String((error as { message?: unknown } | null)?.message ?? error),
        )
  // Never the message: a driver error carries the query parameters (tenant text),
  // and process logs are outside row-level security (see safe-error.ts).
  const detail = error instanceof StageError ? "StageError" : safeErrorSummary(error)
  console.warn(`[INGEST] job ${job.id} tenant=${job.tenantId} ${stageError.code}: ${detail}`)
  const message = INGESTION_ERROR_MESSAGES[stageError.code] ?? INGESTION_ERROR_MESSAGES.internal
  if (stageError.retryable && job.attempts < job.maxAttempts) {
    await inJobTenant(deps, job, async (tx) =>
      scheduleIngestionRetry({
        tx,
        id: job.id,
        owner: deps.workerId,
        errorCode: stageError.code,
        errorMessage: `${message ?? ""} Retrying.`.trim(),
        delaySeconds: retryDelaySeconds(job.attempts, deps.random),
      }),
    )
    return
  }
  await inJobTenant(deps, job, async (tx) =>
    failIngestionJob({
      tx,
      id: job.id,
      owner: deps.workerId,
      errorCode: stageError.code,
      errorMessage: message ?? "",
    }),
  )
}

/**
 * Drains a purge job queued by an earlier build of this branch. Retraction now
 * erases in its own transaction (source-lifecycle.ts) and queues no job.
 */
const runPurge = async (deps: IngestionRunnerDeps, job: IngestionJobSelect): Promise<void> => {
  const sourceId = job.sourceId
  const before = (job.payload as { before?: unknown } | null)?.before
  if (sourceId === null || typeof before !== "string") {
    throw new StageError("internal", false, "purge job without a source or a cut-off")
  }
  await withTenant(deps.db, job.tenantId, async (tx) => {
    const purged = await purgeRetractedSource({ tx, sourceId, before: new Date(before) })
    if (purged.isErr()) {
      throw new StageError("internal", true, purged.error.message)
    }
    const scrubbed = await scrubRetractedSource({ tx, id: sourceId })
    if (scrubbed.isErr()) {
      throw new StageError("internal", true, scrubbed.error.message)
    }
    const logged = await recordSourceEvent({
      tx,
      sourceId,
      kind: "purged",
      actor: job.createdBy,
      reason: `${purged.value.materials} revision material(s) removed`,
    })
    if (logged.isErr()) {
      throw new StageError("internal", true, logged.error.message)
    }
  })
  await inJobTenant(deps, job, async (tx) =>
    advanceIngestionJob({
      tx,
      id: job.id,
      owner: deps.workerId,
      stage: "done",
      status: "ready",
    }),
  )
}

/** Runs a claimed job from its checkpoint to `done` or to a failure. */
export const runClaimedJob = async (
  deps: IngestionRunnerDeps,
  job: IngestionJobSelect,
): Promise<void> => {
  const leaseSeconds = deps.leaseSeconds ?? DEFAULT_LEASE_SECONDS
  if (job.attempts > job.maxAttempts) {
    await inJobTenant(deps, job, async (tx) =>
      failIngestionJob({
        tx,
        id: job.id,
        owner: deps.workerId,
        errorCode: "attempts_exhausted",
        errorMessage: INGESTION_ERROR_MESSAGES.attempts_exhausted ?? "",
      }),
    )
    return
  }
  let leaseLost = false
  const keepLease = async (): Promise<void> => {
    const held = await inJobTenant(deps, job, async (tx) =>
      heartbeatIngestionJob({
        tx,
        id: job.id,
        owner: deps.workerId,
        leaseSeconds,
      }),
    )
    // A failed heartbeat is not a lost lease; a false answer is.
    if (held.isOk() && !held.value) {
      leaseLost = true
    }
  }
  const beat = setInterval(() => {
    void keepLease()
  }, deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS)
  try {
    if (job.kind === "purge_source") {
      await runPurge(deps, job)
      return
    }
    const stored = readPayload(job)
    const material = await loadMaterial(deps, job)
    const { text, revisionNo, segments } = await loadText(deps, job, stored)
    const payload = { ...stored, text }
    let stage = job.stage as IngestionStage
    while (stage !== "done") {
      const outcome = await runStage(deps, job, stage, payload, material, revisionNo, segments)
      if (leaseLost) {
        return
      }
      // A revision older than the source's current one is history (indexed, not current,
      // no cards); one of a retracted source is left for the purge.
      const final =
        outcome.retracted === true ? "retracted" : outcome.superseded === true ? "superseded" : null
      const next = final !== null ? "done" : nextStage(stage, payload)
      const advanced = await inJobTenant(deps, job, async (tx) =>
        advanceIngestionJob({
          tx,
          id: job.id,
          owner: deps.workerId,
          stage: next,
          status: final ?? statusAfter(next),
          coverage: outcome.coverage,
          error: outcome.partial,
        }),
      )
      if (advanced.isErr() || advanced.value === null) {
        return
      }
      stage = next
    }
  } catch (error) {
    await settleFailure(deps, job, error)
  } finally {
    clearInterval(beat)
  }
}

/**
 * Claims up to `limit` jobs across the allowed tenants — each claim inside that
 * tenant's `withTenant`, starting from a random tenant so a busy one does not
 * starve the rest — and runs them concurrently. Returns how many ran.
 */
export const runIngestionTick = async (deps: IngestionRunnerDeps, limit = 2): Promise<number> => {
  const tenants = typeof deps.tenants === "function" ? await deps.tenants() : deps.tenants
  if (tenants.length === 0) {
    return 0
  }
  const start = Math.floor((deps.random ?? Math.random)() * tenants.length) % tenants.length
  const order = [...tenants.slice(start), ...tenants.slice(0, start)]
  const claimed: IngestionJobSelect[] = []
  for (const tenantId of order) {
    if (claimed.length >= limit) {
      break
    }
    // Sequential on purpose: each claim takes what the previous ones left of `limit`.
    // oxlint-disable-next-line no-await-in-loop
    const res = await withTenant(deps.db, tenantId, async (tx) =>
      claimIngestionJobs({
        tx,
        owner: deps.workerId,
        limit: limit - claimed.length,
        leaseSeconds: deps.leaseSeconds ?? DEFAULT_LEASE_SECONDS,
      }),
    )
    if (res.isErr()) {
      console.error(
        `[INGEST] claim failed tenant=${tenantId}: ${safeErrorSummary(res.error.originalError)}`,
      )
      continue
    }
    claimed.push(...res.value)
  }
  await Promise.all(claimed.map(async (job) => runClaimedJob(deps, job)))
  return claimed.length
}
