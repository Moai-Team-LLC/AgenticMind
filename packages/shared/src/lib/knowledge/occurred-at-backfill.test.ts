// oxlint-disable node/no-process-env
// oxlint-disable-next-line import/no-unassigned-import -- side-effect import; must run before settings
import "@agenticmind/shared/lib/knowledge/_test-env"
import type { Database } from "@agenticmind/shared/database/client"

import { createClient, withTenant } from "@agenticmind/shared/database/client"
import { EMBEDDING_DIMENSIONS } from "@agenticmind/shared/database/schema/knowledge/_config"
import { nopBlobStore } from "@agenticmind/shared/lib/knowledge/blobstore"
import { runIngestionTick } from "@agenticmind/shared/lib/knowledge/ingestion-runner"
import { klIngest } from "@agenticmind/shared/lib/knowledge/mcp-tools"
import { sql } from "drizzle-orm"
import { okAsync } from "neverthrow"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * Dating a corpus delivered before contract 1.12 could carry `occurredAt`: a
 * repeated kl_ingest with the same idempotencyKey and an `occurredAt` fills a
 * missing date, never rewrites one, says which it did (`occurredAtFilled`), and
 * re-indexes nothing — no passage, embedding, card or job. Only the caller's own
 * tenant is touched, also over a connection row-level security does not bind
 * (a superuser, as here).
 */

const DB_URL = process.env.DATABASE_URL ?? ""

type IngestOut = { materialId: string; existed: boolean; occurredAtFilled?: boolean }

describe.skipIf(DB_URL === "")("occurredAt backfill through kl_ingest (real Postgres)", () => {
  const TENANT_A = randomUUID()
  const TENANT_B = randomUUID()
  const ACTOR = randomUUID()
  const SCOPES = ["knowledge:read", "knowledge:write"]
  const TEXT = "[10:02] Алекс: экспорт отчёта занимает десять минут."
  const created: string[] = []
  let db: Database
  let embedded = 0

  const unit = Array.from({ length: EMBEDDING_DIMENSIONS }, (_v, i) => (i === 0 ? 1 : 0))

  const tick = async (tenant: string) =>
    runIngestionTick(
      {
        db,
        workerId: `test-${randomUUID()}`,
        tenants: [tenant],
        embed: (texts: string[]) => {
          embedded += texts.length
          return okAsync(texts.map(() => unit))
        },
      },
      50,
    )

  const ingest = async (tenant: string, extra: Record<string, unknown>): Promise<IngestOut> => {
    const out = (await withTenant(db, tenant, async (tx) =>
      klIngest(
        { tx, actorUuid: ACTOR, scopes: SCOPES, blobStore: nopBlobStore },
        { title: `Granola · ${randomUUID()}`, text: TEXT, async: true, ...extra },
      ),
    )) as IngestOut
    if (!created.includes(out.materialId)) {
      created.push(out.materialId)
    }
    await tick(tenant)
    return out
  }

  /** What re-indexing would change, read for one material. */
  const footprint = async (materialId: string) => {
    const res = await db.execute(sql`
      select (select count(*)::int from chunks where material_id = ${materialId}::uuid) as chunks,
             (select count(*)::int from chunks where material_id = ${materialId}::uuid
                and embedding is not null) as embeddings,
             (select count(*)::int from knowledge_cards where material_id = ${materialId}::uuid) as cards,
             (select count(*)::int from ingestion_jobs where material_id = ${materialId}::uuid) as jobs,
             (select max(created_at)::text from chunks where material_id = ${materialId}::uuid) as newest_chunk`)
    return res.rows[0] as Record<string, unknown>
  }

  const occurredAt = async (materialId: string): Promise<string | null> => {
    const res = await db.execute(
      sql`select to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at from materials where id = ${materialId}::uuid`,
    )
    return (res.rows[0] as { at: string | null } | undefined)?.at ?? null
  }

  beforeAll(() => {
    db = createClient(DB_URL)
  })

  afterAll(async () => {
    for (const id of created) {
      await db.execute(sql`delete from ingestion_jobs where material_id = ${id}::uuid`)
      await db.execute(sql`delete from materials where id = ${id}::uuid`)
    }
    for (const t of [TENANT_A, TENANT_B]) {
      await db.execute(sql`delete from knowledge_corpus where tenant_id = ${t}::uuid`)
    }
    await (db as unknown as { $client: { end: () => Promise<void> } }).$client.end()
  })

  it("fills a missing date and re-indexes nothing", async () => {
    const key = `granola:${randomUUID()}`
    const first = await ingest(TENANT_A, { idempotencyKey: key })
    expect(first.existed).toBe(false)
    expect(first.occurredAtFilled).toBeUndefined()
    expect(await occurredAt(first.materialId)).toBeNull()
    const before = await footprint(first.materialId)
    // control: the first delivery was indexed, so "nothing changed" can be seen
    expect(before.chunks as number).toBeGreaterThan(0)
    expect(before.embeddings).toBe(before.chunks)
    const embeddedBefore = embedded

    const repeat = await ingest(TENANT_A, {
      idempotencyKey: key,
      occurredAt: "2026-10-14T09:00:00Z",
    })
    expect(repeat).toMatchObject({
      materialId: first.materialId,
      existed: true,
      occurredAtFilled: true,
    })
    expect(await occurredAt(first.materialId)).toBe("2026-10-14T09:00:00Z")
    expect(await footprint(first.materialId)).toEqual(before)
    expect(embedded - embeddedBefore).toBe(0)
  })

  it("never rewrites a date the material already has, and says so", async () => {
    const key = `granola:${randomUUID()}`
    const first = await ingest(TENANT_A, {
      idempotencyKey: key,
      occurredAt: "2026-10-14T09:00:00Z",
    })
    const before = await footprint(first.materialId)
    const again = await ingest(TENANT_A, {
      idempotencyKey: key,
      occurredAt: "2026-11-30T09:00:00Z",
    })
    expect(again).toMatchObject({
      materialId: first.materialId,
      existed: true,
      occurredAtFilled: false,
    })
    expect(await occurredAt(first.materialId)).toBe("2026-10-14T09:00:00Z")
    expect(await footprint(first.materialId)).toEqual(before)
  })

  it("another tenant's material under the same key is neither returned nor dated", async () => {
    const key = `granola:${randomUUID()}`
    const mine = await ingest(TENANT_A, { idempotencyKey: key })
    const theirs = await ingest(TENANT_B, {
      idempotencyKey: key,
      occurredAt: "2026-10-14T09:00:00Z",
    })
    expect(theirs.existed).toBe(false)
    expect(theirs.materialId).not.toBe(mine.materialId)
    expect(theirs.occurredAtFilled).toBeUndefined()
    expect(await occurredAt(mine.materialId)).toBeNull()
    expect(await occurredAt(theirs.materialId)).toBe("2026-10-14T09:00:00Z")
  })
})
