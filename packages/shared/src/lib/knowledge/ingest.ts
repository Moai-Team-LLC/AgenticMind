/**
 * High-level ingestion orchestrator — the single entry to populate the
 * knowledge base. Wires the engine end-to-end: upload (blob + material row) →
 * index (sanitize → chunk → embed → cards) → optional graph extraction
 * (entities/relations → GraphStore). Used by the `kl_ingest` MCP tool and the
 * `scripts/ingest.ts` CLI so the base can actually be filled.
 */

import type { Transaction } from "@agenticmind/shared/database/client"
import type { KnowledgeBlobStore } from "@agenticmind/shared/lib/knowledge/blobstore"
import type { GraphStore } from "@agenticmind/shared/lib/knowledge/graph-store"
import type { Lifecycle } from "@agenticmind/shared/lib/knowledge/source-trust"

import {
  findMaterialsByIdempotencyKey,
  getMaterial,
  getMaterialStats,
  mergeMaterialMetadata,
  updateMaterialLifecycle,
} from "@agenticmind/shared/database/query/knowledge/materials"
import { isSupportedLanguage } from "@agenticmind/shared/database/schema/knowledge/_config"
import { recordDocumentGuardFlags } from "@agenticmind/shared/lib/knowledge/document-guard-flags"
import { makeFlagCollector } from "@agenticmind/shared/lib/knowledge/document-input"
import { extractGraph } from "@agenticmind/shared/lib/knowledge/graphrag-extractor"
import { indexMaterial } from "@agenticmind/shared/lib/knowledge/indexer"
import { uploadManual } from "@agenticmind/shared/lib/knowledge/ingestion"
import { sql } from "drizzle-orm"
import { ResultAsync } from "neverthrow"

export type IngestError = { readonly type: "ingest_error"; readonly message: string }
const ingestError = (message: string): IngestError => {
  return { type: "ingest_error", message }
}

export type IngestResult = {
  materialId: string
  title: string
  /** Material status after this call (embedded once indexing finished). */
  status: string
  chunkCount: number
  /** Fact cards stored for the material (0 when cards are off). */
  cardCount: number
  entities: number
  relations: number
  /** True when the idempotency key matched an earlier material; nothing was written. */
  existed: boolean
}

/** 1–200 chars from a URL- and log-safe alphabet; the same rule as the MCP schema. */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:._#-]{1,200}$/u

const safeFilename = (title: string): string => {
  const base = title
    .trim()
    .replaceAll(/[^\p{L}\p{N}._-]+/gu, "_")
    .slice(0, 80)
  return `${base === "" ? "material" : base}.txt`
}

/**
 * Returns the material an earlier call stored under `key`, or null. Serialises
 * callers with the same key (per tenant) on a transaction-scoped advisory lock,
 * so a concurrent second call waits for the first to commit and then finds it.
 * The lock is released when the caller's transaction ends.
 */
const claimIdempotencyKey = async (tx: Transaction, key: string): Promise<IngestResult | null> => {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(coalesce(current_setting('app.current_tenant', true), '') || ':' || ${key}, 0))`,
  )
  const found = await findMaterialsByIdempotencyKey({ tx, key })
  if (found.isErr()) {
    throw ingestError(`idempotency lookup: ${found.error.message}`)
  }
  const earlier = found.value[0]
  if (earlier === undefined) {
    return null
  }
  const stats = await getMaterialStats({ tx, id: earlier.id })
  if (stats.isErr()) {
    throw ingestError(`idempotency stats: ${stats.error.message}`)
  }
  return {
    materialId: earlier.id,
    title: earlier.title,
    status: earlier.status,
    chunkCount: stats.value.chunkCount,
    cardCount: stats.value.cardCount,
    entities: 0,
    relations: 0,
    existed: true,
  }
}

/**
 * Ingests a piece of text as a material. Without `idempotencyKey` each call
 * creates a new material. With it, a repeated call (also a concurrent one)
 * returns the first material with `existed: true` and writes nothing; the key
 * is stored in the material's metadata, merged with whatever is there. Graph
 * extraction only runs when `graphragEnabled` and a `graph` store are provided.
 */
export const ingestText = (props: {
  tx: Transaction
  blobStore: KnowledgeBlobStore
  graph?: GraphStore
  title: string
  text: string
  contentType?: string
  cardsEnabled?: boolean
  /** Run the acceptance evaluator on extracted cards before storage. Default off. */
  acceptanceEvaluator?: boolean
  graphragEnabled?: boolean
  language?: string
  /** Content lifecycle to stamp on the material (default active). */
  lifecycle?: Lifecycle
  /** Source trust tier to stamp on the material (default 0). */
  trustTier?: number
  /** Makes the call idempotent per tenant; see IDEMPOTENCY_KEY_PATTERN. */
  idempotencyKey?: string
}): ResultAsync<IngestResult, IngestError> => {
  const title = props.title.trim()
  const text = props.text
  const bytes = new TextEncoder().encode(text)
  const config =
    props.language !== undefined && isSupportedLanguage(props.language) ? props.language : "simple"

  return ResultAsync.fromPromise(
    (async (): Promise<IngestResult> => {
      const key = props.idempotencyKey
      if (key !== undefined) {
        if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
          throw ingestError("idempotencyKey must be 1-200 chars of [A-Za-z0-9:._#-]")
        }
        const earlier = await claimIdempotencyKey(props.tx, key)
        if (earlier !== null) {
          return earlier
        }
      }

      const mat = await uploadManual({
        tx: props.tx,
        blobStore: props.blobStore,
        upload: {
          filename: safeFilename(title),
          title,
          contentType: props.contentType ?? "text/plain",
          sizeBytes: bytes.length,
          body: bytes,
          ftsConfig: config,
        },
      })
      if (mat.isErr()) {
        throw ingestError(`upload: ${mat.error.message}`)
      }
      const material = mat.value

      if (key !== undefined) {
        const keyed = await mergeMaterialMetadata({
          tx: props.tx,
          id: material.id,
          patch: { idempotencyKey: key },
        })
        if (keyed.isErr()) {
          throw ingestError(`idempotency key: ${keyed.error.message}`)
        }
      }

      // Stamp trust metadata when supplied (default: active / tier 0 from the schema).
      if (props.lifecycle !== undefined || props.trustTier !== undefined) {
        const stamped = await updateMaterialLifecycle({
          tx: props.tx,
          id: material.id,
          ...(props.lifecycle !== undefined ? { lifecycle: props.lifecycle } : {}),
          ...(props.trustTier !== undefined ? { trustTier: props.trustTier } : {}),
        })
        if (stamped.isErr()) {
          throw ingestError(`trust: ${stamped.error.message}`)
        }
      }

      const indexed = await indexMaterial({
        tx: props.tx,
        material: { id: material.id, title: material.title, ftsConfig: material.ftsConfig },
        body: text,
        cardsEnabled: props.cardsEnabled,
        acceptanceEvaluator: props.acceptanceEvaluator,
      })
      if (indexed.isErr()) {
        throw ingestError(`index: ${indexed.error.message}`)
      }

      let entities = 0
      let relations = 0
      if (props.graphragEnabled === true && props.graph !== undefined) {
        const graphFlags = makeFlagCollector()
        const g = await extractGraph({
          materialId: material.id,
          materialTitle: material.title,
          body: text,
          onGuardFlags: graphFlags.add,
        })
        await recordDocumentGuardFlags({
          tx: props.tx,
          materialId: material.id,
          tool: "graphrag_extract",
          body: text,
          flags: graphFlags.flags(),
        })
        if (g.isOk()) {
          const up = await props.graph.upsertExtraction(g.value)
          if (up.isOk()) {
            entities = g.value.entities.length
            relations = g.value.relations.length
          }
        }
      }

      const after = await getMaterial({ tx: props.tx, id: material.id })
      const stats = await getMaterialStats({ tx: props.tx, id: material.id })
      if (after.isErr() || stats.isErr()) {
        throw ingestError("ingested, but the material could not be read back")
      }

      return {
        materialId: material.id,
        title: material.title,
        status: after.value?.status ?? material.status,
        chunkCount: indexed.value.chunkCount,
        cardCount: stats.value.cardCount,
        entities,
        relations,
        existed: false,
      }
    })(),
    (e) =>
      e !== null &&
      typeof e === "object" &&
      "type" in e &&
      (e as IngestError).type === "ingest_error"
        ? (e as IngestError)
        : ingestError(e instanceof Error ? e.message : String(e)),
  )
}
