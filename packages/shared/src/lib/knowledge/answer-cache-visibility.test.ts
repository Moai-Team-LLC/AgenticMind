// oxlint-disable node/no-process-env
// oxlint-disable-next-line import/no-unassigned-import -- side-effect import; must run before settings
import "@agenticmind/shared/lib/knowledge/_test-env"
import type { Database } from "@agenticmind/shared/database/client"
import type { Citation } from "@agenticmind/shared/lib/knowledge/synth"

import { createClient, withTenant } from "@agenticmind/shared/database/client"
import {
  lookupAnswer,
  storeAnswer,
} from "@agenticmind/shared/database/query/knowledge/answer-cache"
import { searchChunks } from "@agenticmind/shared/database/query/knowledge/chunks"
import { EMBEDDING_DIMENSIONS } from "@agenticmind/shared/database/schema/knowledge/_config"
import { hashQuestion } from "@agenticmind/shared/lib/knowledge/answer-cache-keys"
import { runIngestionTick } from "@agenticmind/shared/lib/knowledge/ingestion-runner"
import {
  retractSource,
  setSourceAvailability,
} from "@agenticmind/shared/lib/knowledge/source-lifecycle"
import { upsertSource } from "@agenticmind/shared/lib/knowledge/source-upsert"
import { sql } from "drizzle-orm"
import { okAsync } from "neverthrow"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * The answer cache (kl_ask_global without a scope) against a real Postgres: a
 * cached answer is served only while every material it cites is still
 * retrievable — the same predicate search applies. A superseded revision, an
 * unavailable source and a retracted one stop it at once, not when the TTL
 * (7 days) runs out.
 */

const DB_URL = process.env.DATABASE_URL ?? ""

describe.skipIf(DB_URL === "")("answer cache follows source visibility (real Postgres)", () => {
  const TENANT = randomUUID()
  const ACTOR = randomUUID()
  const SCOPES = ["knowledge:read", "knowledge:write", "knowledge:admin"]
  const sources: string[] = []
  let db: Database

  const unit = Array.from({ length: EMBEDDING_DIMENSIONS }, (_v, i) => (i === 0 ? 1 : 0))
  const embed = (texts: string[]) => okAsync(texts.map(() => unit))
  const inTenant = async <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, TENANT, fn)
  const tick = async () =>
    runIngestionTick({ db, workerId: `test-${randomUUID()}`, tenants: [TENANT], embed }, 50)

  const indexed = async (externalId: string, text: string) => {
    const out = await inTenant(async (tx) =>
      upsertSource(
        { tx, actorUuid: ACTOR, scopes: SCOPES },
        { source: { sourceType: "doc", externalId }, revision: { text } },
      ),
    )
    if (out.outcome !== "accepted") {
      throw new Error(`expected accepted, got ${out.outcome}`)
    }
    if (!sources.includes(out.sourceId)) {
      sources.push(out.sourceId)
    }
    await tick()
    return out.materialId ?? ""
  }

  // Each question gets its own direction, so the cosine stage never answers one
  // test's question with another test's cached row.
  const directions = new Map<string, number[]>()
  const directionOf = (question: string): number[] => {
    const known = directions.get(question)
    if (known !== undefined) {
      return known
    }
    const axis = directions.size + 1
    const v = Array.from({ length: EMBEDDING_DIMENSIONS }, (_v, i) => (i === axis ? 1 : 0))
    directions.set(question, v)
    return v
  }

  const cache = async (question: string, materialId: string) => {
    const citation = {
      number: 1,
      materialId,
      chunkId: randomUUID(),
      title: "doc",
      snippet: "cited",
      score: 1,
    } as unknown as Citation
    const stored = await inTenant(async (tx) =>
      storeAnswer({
        tx,
        entry: {
          questionHash: hashQuestion(question),
          questionText: question,
          questionEmbedding: directionOf(question),
          answerText: `answer to ${question}`,
          citations: [citation],
          sourceMaterialIds: [materialId],
          sourceFingerprint: "test",
          answerModel: "test",
        },
      }),
    )
    expect(stored.isOk()).toBe(true)
  }

  const cached = async (question: string) =>
    inTenant(async (tx) => {
      const r = await lookupAnswer({ tx, question, queryEmbedding: directionOf(question) })
      return r._unsafeUnwrap()?.sourceMaterialIds ?? null
    })

  const searchable = async (materialId: string) =>
    inTenant(async (tx) => {
      const r = await searchChunks({ tx, queryEmbedding: unit, limit: 200 })
      return r._unsafeUnwrap().some((h) => h.materialId === materialId)
    })

  beforeAll(() => {
    db = createClient(DB_URL)
  })

  afterAll(async () => {
    await db.execute(sql`delete from answer_cache where tenant_id = ${TENANT}::uuid`)
    for (const id of sources) {
      await db.execute(
        sql`delete from materials where id in (select material_id from source_revisions where source_id = ${id}::uuid)`,
      )
      await db.execute(sql`delete from knowledge_sources where id = ${id}::uuid`)
    }
    await db.execute(sql`delete from knowledge_corpus where tenant_id = ${TENANT}::uuid`)
    await (db as unknown as { $client: { end: () => Promise<void> } }).$client.end()
  })

  it("a superseded revision is no longer served from the cache", async () => {
    const externalId = `sup-${randomUUID()}`
    const m1 = await indexed(externalId, "export takes ten minutes")
    const q = `how long does export take ${randomUUID()}`
    await cache(q, m1)
    // Control: served while m1 is the current revision.
    expect(await cached(q)).toEqual([m1])
    await indexed(externalId, "export takes two minutes")
    expect(await searchable(m1)).toBe(false)
    expect(await cached(q), "cache served a superseded revision").toBeNull()
  })

  it("an unavailable source is no longer served, and is again once it is back", async () => {
    const externalId = `una-${randomUUID()}`
    const m = await indexed(externalId, "the beta plan is secret")
    const q = `what is the beta plan ${randomUUID()}`
    await cache(q, m)
    expect(await cached(q)).toEqual([m])
    const identity = { connectionId: "default", sourceType: "doc", externalId }
    const set = async (available: boolean) =>
      inTenant(async (tx) =>
        setSourceAvailability(
          { tx, actorUuid: ACTOR, scopes: SCOPES },
          identity,
          available,
          "file moved",
        ),
      )
    expect(await set(false)).toEqual({ outcome: "updated" })
    expect(await cached(q), "cache served an unavailable source").toBeNull()
    expect(await set(true)).toEqual({ outcome: "updated" })
    expect(await cached(q)).toEqual([m])
  })

  it("a retracted source is no longer served", async () => {
    const externalId = `ret-${randomUUID()}`
    const m = await indexed(externalId, "the alpha plan is secret")
    const q = `what is the alpha plan ${randomUUID()}`
    await cache(q, m)
    expect(await cached(q)).toEqual([m])
    await inTenant(async (tx) =>
      retractSource(
        { tx, actorUuid: ACTOR, scopes: SCOPES },
        { identity: { connectionId: "default", sourceType: "doc", externalId } },
        "erasure request",
      ),
    )
    expect(await cached(q), "cache served a retracted source").toBeNull()
  })

  it("a material without a source is served as before", async () => {
    const plain = await inTenant(async (tx) => {
      const res = await tx.execute(
        sql`insert into materials (title, source, status) values ('plain', 'manual', 'embedded') returning id::text as id`,
      )
      return (res.rows[0] as { id: string }).id
    })
    // Its updated_at must predate the cached answer (the drift rule).
    await db.execute(
      sql`update materials set updated_at = now() - interval '1 minute' where id = ${plain}::uuid`,
    )
    const q = `plain question ${randomUUID()}`
    await cache(q, plain)
    expect(await cached(q)).toEqual([plain])
    await db.execute(sql`delete from materials where id = ${plain}::uuid`)
  })
})
