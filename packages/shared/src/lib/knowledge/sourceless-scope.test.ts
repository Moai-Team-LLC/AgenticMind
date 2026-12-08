// oxlint-disable node/no-process-env
// oxlint-disable-next-line import/no-unassigned-import -- side-effect import; must run before settings
import "@agenticmind/shared/lib/knowledge/_test-env"
import type { Database } from "@agenticmind/shared/database/client"
import type { RetrievalScope } from "@agenticmind/shared/database/query/knowledge/retrievable"

import { createClient, withTenant } from "@agenticmind/shared/database/client"
import { searchChunks } from "@agenticmind/shared/database/query/knowledge/chunks"
import { EMBEDDING_DIMENSIONS } from "@agenticmind/shared/database/schema/knowledge/_config"
import { nopBlobStore } from "@agenticmind/shared/lib/knowledge/blobstore"
import { runIngestionTick } from "@agenticmind/shared/lib/knowledge/ingestion-runner"
import { klIngest } from "@agenticmind/shared/lib/knowledge/mcp-tools"
import { sourceRefsFor } from "@agenticmind/shared/lib/knowledge/source-refs"
import { sql } from "drizzle-orm"
import { okAsync } from "neverthrow"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * A material ingested without a source (every kl_ingest with an idempotencyKey,
 * the whole mind-sync corpus) can say when its event happened and what it stands
 * for, so `period` and `mode: "current"` mean the same for it as for a source
 * revision. Without them it stays what it was: canonical, dated by its ingest.
 */

const DB_URL = process.env.DATABASE_URL ?? ""

describe.skipIf(DB_URL === "")("scope on materials without a source (real Postgres)", () => {
  const TENANT = randomUUID()
  const ACTOR = randomUUID()
  const WRITE = ["knowledge:read", "knowledge:write"]
  const created: string[] = []
  let db: Database

  const unit = Array.from({ length: EMBEDDING_DIMENSIONS }, (_v, i) => (i === 0 ? 1 : 0))
  const inTenant = async <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, TENANT, fn)
  const deps = (tx: Parameters<Parameters<typeof withTenant>[2]>[0]) => {
    return { tx, actorUuid: ACTOR, scopes: WRITE, blobStore: nopBlobStore }
  }

  const october = { from: "2026-10-01T00:00:00Z", to: "2026-10-31T23:59:59Z" }
  const aroundNow = () => {
    const now = Date.now()
    return {
      from: new Date(now - 3_600_000).toISOString(),
      to: new Date(now + 3_600_000).toISOString(),
    }
  }

  const ingest = async (extra: Record<string, unknown>) => {
    const out = (await inTenant(async (tx) =>
      klIngest(deps(tx), {
        title: `Granola · планёрка · ${randomUUID()}`,
        text: "[10:02] Алекс: экспорт занимает десять минут.",
        async: true,
        ...extra,
      }),
    )) as { materialId: string; existed: boolean }
    created.push(out.materialId)
    await runIngestionTick(
      {
        db,
        workerId: `test-${randomUUID()}`,
        tenants: [TENANT],
        embed: (texts: string[]) => okAsync(texts.map(() => unit)),
      },
      50,
    )
    return out
  }

  const seenUnder = async (materialId: string, scopes: Record<string, RetrievalScope>) =>
    inTenant(async (tx) => {
      const out: Record<string, boolean> = {}
      for (const [name, scope] of Object.entries(scopes)) {
        // oxlint-disable-next-line no-await-in-loop -- one transaction, read in turn
        const r = await searchChunks({ tx, queryEmbedding: unit, limit: 200, scope })
        out[name] = r._unsafeUnwrap().some((h) => h.materialId === materialId)
      }
      return out
    })

  const refOf = async (materialId: string) =>
    inTenant(async (tx) => {
      const ref = (await sourceRefsFor(tx, [materialId]))(materialId)
      return { knowledgeType: ref.knowledgeType, occurredAt: ref.occurredAt }
    })

  beforeAll(() => {
    db = createClient(DB_URL)
  })

  afterAll(async () => {
    for (const id of created) {
      await db.execute(sql`delete from materials where id = ${id}::uuid`)
    }
    await (db as unknown as { $client: { end: () => Promise<void> } }).$client.end()
  })

  it("a dated piece of evidence is found by its date, and current mode leaves it out", async () => {
    const out = await ingest({
      idempotencyKey: `granola:${randomUUID()}`,
      occurredAt: "2026-10-14T09:00:00Z",
      knowledgeType: "evidence",
    })
    expect(
      await seenUnder(out.materialId, {
        meetingMonth: { period: october },
        ingestHour: { period: aroundNow() },
        current: { mode: "current" },
        research: { mode: "research" },
      }),
    ).toEqual({ meetingMonth: true, ingestHour: false, current: false, research: true })
    expect(await refOf(out.materialId)).toEqual({
      knowledgeType: "evidence",
      occurredAt: "2026-10-14T09:00:00.000Z",
    })
  })

  it("control: without them it is canonical and dated by its ingest, as before", async () => {
    const out = await ingest({ idempotencyKey: `plain:${randomUUID()}` })
    expect(
      await seenUnder(out.materialId, {
        meetingMonth: { period: october },
        ingestHour: { period: aroundNow() },
        current: { mode: "current" },
      }),
    ).toEqual({ meetingMonth: false, ingestHour: true, current: true })
    expect(await refOf(out.materialId)).toEqual({ knowledgeType: "canonical", occurredAt: null })
  })

  it("a repeated key dates a material delivered without a date, and never rewrites one", async () => {
    const key = `granola:${randomUUID()}`
    const first = await ingest({ idempotencyKey: key })
    const repeat = await ingest({ idempotencyKey: key, occurredAt: "2026-10-14T09:00:00Z" })
    expect(repeat).toMatchObject({ materialId: first.materialId, existed: true })
    const again = await ingest({ idempotencyKey: key, occurredAt: "2026-11-30T09:00:00Z" })
    expect(again.materialId).toBe(first.materialId)
    expect(await refOf(first.materialId)).toEqual({
      knowledgeType: "canonical",
      occurredAt: "2026-10-14T09:00:00.000Z",
    })
    expect(await seenUnder(first.materialId, { meetingMonth: { period: october } })).toEqual({
      meetingMonth: true,
    })
  })

  it("refuses the date and type next to a source, which carries its own", async () => {
    await expect(
      inTenant(async (tx) =>
        klIngest(deps(tx), {
          title: "Weekly notes",
          text: "Decided to ship on Friday.",
          source: { sourceType: "doc", externalId: `d-${randomUUID()}` },
          occurredAt: "2026-10-14T09:00:00Z",
        }),
      ),
    ).rejects.toThrow("kl_ingest: with 'source', set knowledgeType in 'source'")
  })
})
