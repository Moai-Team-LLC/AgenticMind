/**
 * Materials repository. CRUD + status/source/metadata mutations + a pg_trgm
 * "did you mean" title suggester. Follows the repo's query-function
 * convention: `{ tx }` props, neverthrow ResultAsync, mapDatabaseError.
 */

import type { Transaction } from "@agenticmind/shared/database/client"
import type { MaterialSelect } from "@agenticmind/shared/database/schema"
import type { MaterialSource, MaterialStatus } from "@agenticmind/shared/lib/knowledge/material"
import type { Lifecycle } from "@agenticmind/shared/lib/knowledge/source-trust"

import { mapDatabaseError } from "@agenticmind/shared/database/database-error"
import { materials } from "@agenticmind/shared/database/schema"
import { currentTenantId } from "@agenticmind/shared/database/schema/knowledge/_tenant"
import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm"
import { okAsync, ResultAsync } from "neverthrow"

export type CreateMaterialInput = {
  id?: string
  title: string
  source: MaterialSource
  mimeType?: string | null
  sizeBytes?: number | null
  storageUri?: string | null
  sourceUrl?: string | null
  createdBy?: string | null
  ftsConfig?: string
}

export type MaterialSuggestion = {
  materialId: string
  title: string
  score: number
}

/** Inserts a material at status=ingesting. id is optional (DB allocates one). */
export const createMaterial = (props: { tx: Transaction; input: CreateMaterialInput }) =>
  ResultAsync.fromPromise(
    (async () => {
      const [created] = await props.tx
        .insert(materials)
        .values({
          ...(props.input.id !== undefined ? { id: props.input.id } : {}),
          title: props.input.title,
          source: props.input.source,
          ftsConfig: props.input.ftsConfig ?? "simple",
          status: "ingesting",
          mimeType: props.input.mimeType ?? null,
          sizeBytes: props.input.sizeBytes ?? null,
          storageUri: props.input.storageUri ?? null,
          sourceUrl: props.input.sourceUrl ?? null,
          createdBy: props.input.createdBy ?? null,
        })
        .returning()
      return created ?? null
    })(),
    mapDatabaseError,
  )

/** Fetches one material by id, or null when missing. */
export const getMaterial = (props: { tx: Transaction; id: string }) =>
  ResultAsync.fromPromise(
    (async (): Promise<MaterialSelect | null> => {
      const [found] = await props.tx
        .select()
        .from(materials)
        .where(eq(materials.id, props.id))
        .limit(1)
      return found ?? null
    })(),
    mapDatabaseError,
  )

/** Lists materials newest-first, optionally filtered by source/status. */
export const listMaterials = (props: {
  tx: Transaction
  source?: MaterialSource
  status?: MaterialStatus
  limit?: number
  offset?: number
}) => {
  const limit =
    props.limit !== undefined && props.limit > 0 && props.limit <= 500 ? props.limit : 100
  const offset = props.offset !== undefined && props.offset >= 0 ? props.offset : 0
  const filters = [
    props.source !== undefined ? eq(materials.source, props.source) : undefined,
    props.status !== undefined ? eq(materials.status, props.status) : undefined,
  ].filter((f) => f !== undefined)
  return ResultAsync.fromPromise(
    props.tx
      .select()
      .from(materials)
      .where(filters.length > 0 ? and(...filters) : undefined)
      .orderBy(desc(materials.createdAt))
      .limit(limit)
      .offset(offset),
    mapDatabaseError,
  )
}

/** Sets status (+ optional error message), touching updated_at. Returns the row or null. */
export const updateMaterialStatus = (props: {
  tx: Transaction
  id: string
  status: MaterialStatus
  errorMessage?: string | null
}) =>
  ResultAsync.fromPromise(
    (async () => {
      const [updated] = await props.tx
        .update(materials)
        .set({
          status: props.status,
          errorMessage: props.errorMessage ?? null,
          updatedAt: sql`now()`,
        })
        .where(eq(materials.id, props.id))
        .returning()
      return updated ?? null
    })(),
    mapDatabaseError,
  )

/**
 * Sets a material's content lifecycle (active | deprecated | superseded |
 * archived) and/or trust tier — the trust metadata retrieval weighs. Either
 * field is optional; an omitted field is left unchanged.
 */
export const updateMaterialLifecycle = (props: {
  tx: Transaction
  id: string
  lifecycle?: Lifecycle
  trustTier?: number
}) =>
  ResultAsync.fromPromise(
    (async () => {
      const [updated] = await props.tx
        .update(materials)
        .set({
          ...(props.lifecycle !== undefined ? { lifecycle: props.lifecycle } : {}),
          ...(props.trustTier !== undefined ? { trustTier: props.trustTier } : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(materials.id, props.id))
        .returning()
      return updated ?? null
    })(),
    mapDatabaseError,
  )

/** Changes source + source URL (used by from-url after a manual upload). */
export const setMaterialSource = (props: {
  tx: Transaction
  id: string
  source: MaterialSource
  sourceUrl: string | null
}) =>
  ResultAsync.fromPromise(
    (async () => {
      const [updated] = await props.tx
        .update(materials)
        .set({ source: props.source, sourceUrl: props.sourceUrl, updatedAt: sql`now()` })
        .where(eq(materials.id, props.id))
        .returning()
      return updated ?? null
    })(),
    mapDatabaseError,
  )

/** Replaces the JSONB metadata sidecar (null clears it), touching updated_at. */
export const setMaterialMetadata = (props: {
  tx: Transaction
  id: string
  metadata: Record<string, unknown> | null
}) =>
  ResultAsync.fromPromise(
    (async () => {
      const [updated] = await props.tx
        .update(materials)
        .set({ metadata: props.metadata, updatedAt: sql`now()` })
        .where(eq(materials.id, props.id))
        .returning()
      return updated ?? null
    })(),
    mapDatabaseError,
  )

/**
 * Merges keys into the JSONB metadata sidecar without dropping the existing
 * ones (setMaterialMetadata replaces it wholesale), touching updated_at.
 */
export const mergeMaterialMetadata = (props: {
  tx: Transaction
  id: string
  patch: Record<string, unknown>
}) =>
  ResultAsync.fromPromise(
    (async () => {
      const patch = JSON.stringify(props.patch)
      const [updated] = await props.tx
        .update(materials)
        .set({
          metadata: sql`coalesce(${materials.metadata}, '{}'::jsonb) || ${patch}::jsonb`,
          updatedAt: sql`now()`,
        })
        .where(eq(materials.id, props.id))
        .returning()
      return updated ?? null
    })(),
    mapDatabaseError,
  )

/**
 * Materials whose metadata carries this idempotency key, oldest first. Runs in
 * the caller's transaction, so row-level security limits it to one tenant.
 * There is no index on the key: a sequential scan of one tenant's materials.
 */
/**
 * Sets when a sourceless material's event happened and what it stands for, each
 * only where it is still unset: a repeated delivery fills a gap, never rewrites.
 */
export const fillMaterialDescriptors = (props: {
  tx: Transaction
  id: string
  occurredAt?: string
  knowledgeType?: string
}) =>
  ResultAsync.fromPromise(
    props.tx
      .update(materials)
      .set({
        ...(props.occurredAt === undefined
          ? {}
          : {
              occurredAt: sql`coalesce(${materials.occurredAt}, ${props.occurredAt}::timestamptz)`,
            }),
        ...(props.knowledgeType === undefined
          ? {}
          : { knowledgeType: sql`coalesce(${materials.knowledgeType}, ${props.knowledgeType})` }),
        updatedAt: sql`now()`,
      })
      .where(eq(materials.id, props.id)),
    mapDatabaseError,
  )

/** occurredAt / knowledgeType of the given materials that have either set. */
export const materialDescriptors = (props: { tx: Transaction; materialIds: readonly string[] }) =>
  props.materialIds.length === 0
    ? okAsync([])
    : ResultAsync.fromPromise(
        props.tx
          .select({
            id: materials.id,
            occurredAt: materials.occurredAt,
            knowledgeType: materials.knowledgeType,
          })
          .from(materials)
          .where(
            and(
              inArray(materials.id, [...props.materialIds]),
              or(isNotNull(materials.occurredAt), isNotNull(materials.knowledgeType)),
            ),
          ),
        mapDatabaseError,
      )

/** Materials stored under an idempotency key in the current tenant. The key is
 * unique per tenant only, so the tenant is stated here too: row-level security
 * does not apply to a superuser or the table owner (see currentTenantId). */
export const findMaterialsByIdempotencyKey = (props: { tx: Transaction; key: string }) =>
  ResultAsync.fromPromise(
    props.tx
      .select()
      .from(materials)
      .where(
        and(
          eq(materials.tenantId, currentTenantId),
          sql`${materials.metadata}->>'idempotencyKey' = ${props.key}`,
        ),
      )
      .orderBy(materials.createdAt, materials.id),
    mapDatabaseError,
  )

/** Chunk and fact-card counts for one material. */
export const getMaterialStats = (props: { tx: Transaction; id: string }) =>
  ResultAsync.fromPromise(
    (async (): Promise<{ chunkCount: number; cardCount: number }> => {
      const res = await props.tx.execute(
        sql`select (select count(*)::int from chunks where material_id = ${props.id}::uuid) as chunk_count,
                   (select count(*)::int from knowledge_cards where material_id = ${props.id}::uuid) as card_count`,
      )
      const row = res.rows[0] as { chunk_count?: number; card_count?: number } | undefined
      return { chunkCount: row?.chunk_count ?? 0, cardCount: row?.card_count ?? 0 }
    })(),
    mapDatabaseError,
  )

/** Deletes a material (chunks/cards cascade). Returns the deleted row or null. */
export const deleteMaterial = (props: { tx: Transaction; id: string }) =>
  ResultAsync.fromPromise(
    (async () => {
      const [deleted] = await props.tx
        .delete(materials)
        .where(eq(materials.id, props.id))
        .returning()
      return deleted ?? null
    })(),
    mapDatabaseError,
  )

/**
 * Trigram-similar title suggestions for the "did you mean…" UI. Fails open to
 * an empty list (pg_trgm missing / query error) — it's a UX nicety, not
 * load-bearing.
 */
export const suggestMaterialsByTitle = (props: {
  tx: Transaction
  query: string
  limit?: number
}): ResultAsync<MaterialSuggestion[], never> => {
  if (props.query === "") {
    return okAsync([])
  }
  const limit = props.limit !== undefined && props.limit > 0 && props.limit <= 25 ? props.limit : 5
  const score = sql<number>`similarity(lower(${materials.title}), lower(${props.query}))`
  return ResultAsync.fromPromise(
    props.tx
      .select({ materialId: materials.id, title: materials.title, score })
      .from(materials)
      .where(sql`lower(${materials.title}) % lower(${props.query})`)
      .orderBy(desc(score))
      .limit(limit),
    (error) => error,
  ).orElse(() => okAsync([]))
}
