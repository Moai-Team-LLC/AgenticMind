/**
 * Indexing pipeline orchestration. For one material:
 * sanitize → status=chunking → chunk → status=embedding → embed →
 * upsertChunks → status=embedded, then best-effort card extraction
 * (deterministic tabular path or LLM) that never aborts the vector path.
 *
 * Env/DB-coupled (embedder + repos), so it's exercised at the worker/tRPC
 * layer rather than unit-tested; the pure pieces (sanitize, chunker, cards
 * validation) have their own tests.
 */

import type { Transaction } from "@agenticmind/shared/database/client"
import type { CardInput } from "@agenticmind/shared/database/query/knowledge/cards"
import type { TabularSchema } from "@agenticmind/shared/lib/knowledge/cards-tabular"
import type { Table } from "@agenticmind/shared/lib/knowledge/extract-tabular"

import { upsertCards } from "@agenticmind/shared/database/query/knowledge/cards"
import { upsertChunks } from "@agenticmind/shared/database/query/knowledge/chunks"
import { updateMaterialStatus } from "@agenticmind/shared/database/query/knowledge/materials"
import {
  admitCards,
  evaluateAcceptance,
} from "@agenticmind/shared/lib/knowledge/acceptance-evaluator"
import {
  dropUngroundedCards,
  extractCards,
} from "@agenticmind/shared/lib/knowledge/cards-extractor"
import { extractFromTables } from "@agenticmind/shared/lib/knowledge/cards-tabular"
import { approxTokens, splitText } from "@agenticmind/shared/lib/knowledge/chunker"
import { recordDocumentGuardFlags } from "@agenticmind/shared/lib/knowledge/document-guard-flags"
import { makeFlagCollector } from "@agenticmind/shared/lib/knowledge/document-input"
import {
  embedKnowledgeBatch,
  KNOWLEDGE_EMBEDDING_MODEL,
} from "@agenticmind/shared/lib/knowledge/llm"
import { sanitizeForText } from "@agenticmind/shared/lib/knowledge/sanitize"
import { activeProfile, isStrict } from "@agenticmind/shared/lib/profile"
import { ResultAsync } from "neverthrow"

export type IndexError = { readonly type: "index_error"; readonly message: string }

export type IndexMaterialProps = {
  tx: Transaction
  material: { id: string; title: string; ftsConfig?: string }
  body: string
  /** Tabular hints: when schema + tables are set, cards come from rows (no LLM). */
  extras?: { tables?: Table[]; schema?: TabularSchema }
  /** Gate the LLM cards extractor (KNOWLEDGE_CARDS_ENABLED). */
  cardsEnabled?: boolean
  /** Run the acceptance evaluator on extracted cards before storage
   * (KNOWLEDGE_ACCEPTANCE_EVALUATOR). One extra LLM call; default off. */
  acceptanceEvaluator?: boolean
  /** Fail-closed acceptance: a missing verdict or a failed evaluator leaves cards
   * as `candidate` instead of approved. Defaults to the active profile (on in
   * `strict`), so no caller can forget to pass it. */
  acceptanceFailClosed?: boolean
}

const indexError = (message: string): IndexError => {
  return { type: "index_error", message }
}

const markFailed = async (tx: Transaction, id: string, reason: string): Promise<void> => {
  await updateMaterialStatus({ tx, id, status: "failed", errorMessage: reason })
}

/**
 * Best-effort card extraction + embed + upsert. Never throws — failures are
 * logged and the material stays vector-searchable via chunks alone.
 */
const runCardExtraction = async (props: IndexMaterialProps, body: string): Promise<void> => {
  const { tx, material, extras, cardsEnabled } = props
  try {
    let items: CardInput[] = []
    if (extras?.schema !== undefined && extras.tables !== undefined && extras.tables.length > 0) {
      items = extractFromTables(extras.tables, extras.schema)
    } else if (cardsEnabled === true) {
      const extractFlags = makeFlagCollector()
      const extracted = await extractCards({
        materialTitle: material.title,
        body,
        onGuardFlags: extractFlags.add,
      })
      await recordDocumentGuardFlags({
        tx,
        materialId: material.id,
        tool: "cards_extract",
        body,
        flags: extractFlags.flags(),
      })
      if (extracted.isErr()) {
        console.warn(`index: cards extract failed for ${material.id}: ${extracted.error.message}`)
        return
      }
      // Deterministic grounding filter: drop LLM-extracted cards asserting a figure
      // absent from the source text (a fabricated/garbled number would otherwise be
      // stored and later surface as a card-backed answer). Tabular cards skip this.
      const grounded = dropUngroundedCards(extracted.value, body)
      if (grounded.dropped.length > 0) {
        console.warn(
          `index: dropped ${grounded.dropped.length} ungrounded card(s) for ${material.id}: ${grounded.dropped.join(", ")}`,
        )
      }
      items = grounded.kept
    } else {
      return
    }
    if (items.length === 0) {
      return
    }

    // Acceptance gate (KU contract, 2nd stage): drop rejected noise + status-tag
    // the rest before embedding/storage. A judge failure keeps the extracted
    // items as-is (born approved at the DB) — or, fail-closed (strict), keeps
    // them as candidates with the failure recorded.
    if (props.acceptanceEvaluator === true) {
      const failClosed = props.acceptanceFailClosed ?? isStrict(activeProfile())
      const acceptFlags = makeFlagCollector()
      const judged = await evaluateAcceptance(items, { failClosed, onGuardFlags: acceptFlags.add })
      await recordDocumentGuardFlags({
        tx,
        materialId: material.id,
        tool: "cards_accept",
        body,
        flags: acceptFlags.flags(),
      })
      if (judged.isErr()) {
        console.warn(
          `index: acceptance evaluator failed for ${material.id}: ${judged.error.message}${failClosed ? " (cards kept as candidates)" : ""}`,
        )
      }
      items = admitCards(items, judged, { failClosed })
      if (items.length === 0) {
        return
      }
    }

    const embedded = await embedKnowledgeBatch(items.map((c) => c.body))
    const vectors = embedded.isOk() ? embedded.value : null
    if (vectors === null) {
      console.warn(`index: cards embed failed for ${material.id} (persisting BM25-only)`)
    }
    const withEmbeddings = items.map((c, k) =>
      vectors !== null && vectors[k] !== undefined
        ? { ...c, embedding: vectors[k], embeddingModel: KNOWLEDGE_EMBEDDING_MODEL }
        : c,
    )
    const upserted = await upsertCards({
      tx,
      materialId: material.id,
      items: withEmbeddings,
      ftsConfig: material.ftsConfig,
    })
    if (upserted.isErr()) {
      console.warn(`index: cards upsert failed for ${material.id}: ${upserted.error.message}`)
    }
  } catch (error) {
    console.warn(`index: card extraction crashed for ${material.id}: ${String(error)}`)
  }
}

const runIndex = async (props: IndexMaterialProps): Promise<{ chunkCount: number }> => {
  const { tx, material } = props
  const rawLen = props.body.length
  const body = sanitizeForText(props.body).trim()
  if (body === "") {
    const reason =
      rawLen > 0 ? "extracted text was empty (likely a scan-only PDF — needs OCR)" : "empty body"
    await markFailed(tx, material.id, reason)
    throw indexError(`${reason} for material ${material.id}`)
  }

  const toChunking = await updateMaterialStatus({ tx, id: material.id, status: "chunking" })
  if (toChunking.isErr()) {
    throw indexError(`status→chunking: ${toChunking.error.message}`)
  }

  const pieces = splitText(body)
  if (pieces.length === 0) {
    await markFailed(tx, material.id, "chunker produced 0 chunks")
    throw indexError(`chunker produced 0 chunks for material ${material.id}`)
  }

  const toEmbedding = await updateMaterialStatus({ tx, id: material.id, status: "embedding" })
  if (toEmbedding.isErr()) {
    throw indexError(`status→embedding: ${toEmbedding.error.message}`)
  }

  const embedded = await embedKnowledgeBatch(pieces)
  if (embedded.isErr()) {
    await markFailed(tx, material.id, `embed: ${embedded.error.message}`)
    throw indexError(`embed: ${embedded.error.message}`)
  }
  const vectors = embedded.value
  if (vectors.length !== pieces.length) {
    const msg = `embedder returned ${vectors.length} vectors for ${pieces.length} pieces`
    await markFailed(tx, material.id, msg)
    throw indexError(msg)
  }

  const items = pieces.map((body_, k) => {
    return {
      ordinal: k,
      body: body_,
      tokenCount: approxTokens(body_),
      embedding: vectors[k] ?? null,
      embeddingModel: KNOWLEDGE_EMBEDDING_MODEL,
    }
  })
  const persisted = await upsertChunks({
    tx,
    materialId: material.id,
    items,
    ftsConfig: material.ftsConfig,
  })
  if (persisted.isErr()) {
    await markFailed(tx, material.id, `persist: ${persisted.error.message}`)
    throw indexError(`persist: ${persisted.error.message}`)
  }

  await updateMaterialStatus({ tx, id: material.id, status: "embedded" })

  // Best-effort Tier-1 cards. Skip graphrag for tabular materials (handled
  // Separately). Graph extraction is wired in a later brick.
  await runCardExtraction(props, body)

  return { chunkCount: items.length }
}

/** Runs the full indexing pipeline for one material. */
export const indexMaterial = (
  props: IndexMaterialProps,
): ResultAsync<{ chunkCount: number }, IndexError> =>
  ResultAsync.fromPromise(runIndex(props), (e) =>
    e !== null && typeof e === "object" && "type" in e && (e as IndexError).type === "index_error"
      ? (e as IndexError)
      : indexError(e instanceof Error ? e.message : String(e)),
  )
