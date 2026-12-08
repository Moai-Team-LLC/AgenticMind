// oxlint-disable node/no-process-env
// oxlint-disable-next-line import/no-unassigned-import -- side-effect import; must run before settings
import "@agenticmind/shared/lib/knowledge/_test-env"
import type { Database } from "@agenticmind/shared/database/client"

import { createClient, withTenant } from "@agenticmind/shared/database/client"
import { searchCardsBm25, upsertCards } from "@agenticmind/shared/database/query/knowledge/cards"
import { searchChunksBm25 } from "@agenticmind/shared/database/query/knowledge/chunks"
import { getCorpusRevision } from "@agenticmind/shared/database/query/knowledge/sources"
import { EMBEDDING_DIMENSIONS } from "@agenticmind/shared/database/schema/knowledge/_config"
import { pendingJobTenants } from "@agenticmind/shared/lib/knowledge/_test-ingestion"
import { nopBlobStore } from "@agenticmind/shared/lib/knowledge/blobstore"
import { runIngestionTick } from "@agenticmind/shared/lib/knowledge/ingestion-runner"
import {
  klForget,
  klGetMaterial,
  klSetSourceAvailability,
} from "@agenticmind/shared/lib/knowledge/mcp-tools"
import { klForgetSourceOutput } from "@agenticmind/shared/lib/knowledge/source-contract"
import { SourceInputError, upsertSource } from "@agenticmind/shared/lib/knowledge/source-upsert"
import { sql } from "drizzle-orm"
import { okAsync, ResultAsync } from "neverthrow"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * Retraction and availability (contract 1.12.0) against a real Postgres: a
 * retracted source leaves answers and is erased in the same call — no worker
 * involved — a repeated delivery does not bring it back, and an unavailable
 * source is kept but not answered.
 */

const DB_URL = process.env.DATABASE_URL ?? ""

describe.skipIf(DB_URL === "")("source retraction and availability (real Postgres)", () => {
  const TENANT = randomUUID()
  const ACTOR = randomUUID()
  const OTHER = randomUUID()
  const WRITE = ["knowledge:read", "knowledge:write"]
  const ADMIN = ["knowledge:read", "knowledge:write", "knowledge:admin"]
  const WORD = `zr${randomUUID().replaceAll("-", "").slice(0, 10)}`
  const sources: string[] = []
  let db: Database

  const unit = Array.from({ length: EMBEDDING_DIMENSIONS }, (_v, i) => (i === 0 ? 1 : 0))
  const embed = (texts: string[]) => okAsync(texts.map(() => unit))
  const run = async () =>
    runIngestionTick(
      { db, workerId: `test-${randomUUID()}`, tenants: pendingJobTenants(db), embed },
      50,
    )
  const inTenant = async <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, TENANT, fn)
  const deps = (
    tx: Parameters<Parameters<typeof withTenant>[2]>[0],
    actor = ACTOR,
    scopes = ADMIN,
  ) => {
    return { tx, actorUuid: actor, scopes, blobStore: nopBlobStore }
  }

  const upsert = async (
    args: Parameters<typeof upsertSource>[1],
    actor = ACTOR,
    scopes: string[] = WRITE,
  ) =>
    inTenant(async (tx) => {
      const out = await upsertSource({ tx, actorUuid: actor, scopes }, args)
      if (out.sourceId !== null && !sources.includes(out.sourceId)) {
        sources.push(out.sourceId)
      }
      return out
    })

  const rows = async <T>(query: ReturnType<typeof sql>) => (await db.execute(query)).rows as T[]

  const materialsOf = async (sourceId: string) =>
    (
      await rows<{ id: string }>(
        sql`select material_id::text as id from source_revisions where source_id = ${sourceId}::uuid and material_id is not null order by revision_no`,
      )
    ).map((r) => r.id)

  /** Materials of `ours` that BM25 passage and card search return. */
  const visible = async (ours: readonly string[]) =>
    inTenant(async (tx) => {
      const chunks = await searchChunksBm25({ tx, query: WORD, limit: 100 })
      const cards = await searchCardsBm25({ tx, query: WORD, limit: 100 })
      return [
        ...chunks._unsafeUnwrap().map((h) => `chunk:${h.materialId}`),
        ...cards._unsafeUnwrap().map((h) => `card:${h.materialId}`),
      ]
        .filter((k) => ours.some((id) => k.endsWith(id)))
        .toSorted()
    })

  const withCard = async (materialId: string) =>
    inTenant(async (tx) =>
      upsertCards({
        tx,
        materialId,
        items: [
          {
            kind: "fact",
            subjectType: "topic",
            subjectValue: WORD,
            body: `${WORD} card body.`,
            confidence: 0.9,
            embedding: unit,
            embeddingModel: "test",
          },
        ],
      }),
    )

  const events = async (sourceId: string) =>
    (
      await rows<{ kind: string; reason: string | null }>(
        sql`select kind, reason from source_events where source_id = ${sourceId}::uuid order by created_at, kind`,
      )
    ).map((e) => e.kind)

  const identity = () => {
    return { sourceType: "meeting", externalId: `m-${randomUUID()}`, connectionId: "conn-a" }
  }

  const indexed = async (id: ReturnType<typeof identity>, text: string) => {
    const out = await upsert({ source: id, revision: { text: `${WORD} ${text}` } })
    await run()
    return out
  }

  beforeAll(() => {
    db = createClient(DB_URL)
  })

  afterAll(async () => {
    for (const id of sources) {
      await db.execute(
        sql`delete from materials where id in (select material_id from source_revisions where source_id = ${id}::uuid)`,
      )
      await db.execute(sql`delete from knowledge_sources where id = ${id}::uuid`)
    }
    await db.execute(sql`delete from knowledge_corpus where tenant_id = ${TENANT}::uuid`)
    await (db as unknown as { $client: { end: () => Promise<void> } }).$client.end()
  })

  const leftOf = async (sourceId: string, materials: readonly string[]) => {
    const list = sql.join(
      materials.map((m) => sql`${m}::uuid`),
      sql`, `,
    )
    const [left] = await rows<{
      revisions: number
      materials: number
      chunks: number
      cards: number
      jobs: number
    }>(sql`
      select
        (select count(*)::int from source_revisions where source_id = ${sourceId}::uuid) as revisions,
        (select count(*)::int from materials where id in (${list})) as materials,
        (select count(*)::int from chunks where material_id in (${list})) as chunks,
        (select count(*)::int from knowledge_cards where material_id in (${list})) as cards,
        (select count(*)::int from ingestion_jobs where source_id = ${sourceId}::uuid) as jobs
    `)
    return left
  }

  it("retraction hides a source and erases what it left in the same call", async () => {
    const id = identity()
    const v1 = await indexed(id, "first take")
    const sourceId = v1.sourceId ?? ""
    await indexed(id, "second take")
    const [m1, m2] = await materialsOf(sourceId)
    await withCard(m2 ?? "")
    expect(await visible([m1 ?? "", m2 ?? ""])).toEqual([`card:${m2}`, `chunk:${m2}`])
    const corpusBefore = (await inTenant(async (tx) => getCorpusRevision({ tx })))._unsafeUnwrap()

    const out = await inTenant(async (tx) =>
      klForget(deps(tx), {
        id: id.externalId,
        sourceType: "meeting",
        connectionId: "conn-a",
        reason: "erasure request",
      }),
    )
    expect(klForgetSourceOutput.parse(out)).toEqual(out)
    expect(out).toMatchObject({ id: id.externalId, retracted: true, sourceId })
    expect(out).not.toHaveProperty("purgeJobId")
    expect(await visible([m1 ?? "", m2 ?? ""])).toEqual([])
    expect((await inTenant(async (tx) => getCorpusRevision({ tx })))._unsafeUnwrap()).toBe(
      corpusBefore + 1,
    )
    // Erased by the call itself: no worker tick ran, and no job is left to run.
    expect(await leftOf(sourceId, [m1 ?? "", m2 ?? ""])).toEqual({
      revisions: 0,
      materials: 0,
      chunks: 0,
      cards: 0,
      jobs: 0,
    })
    const source = await rows<{ title: string; tombstoned: boolean; reason: string }>(
      sql`select title, tombstoned_at is not null as tombstoned, tombstone_reason as reason from knowledge_sources where id = ${sourceId}::uuid`,
    )
    expect(source[0]).toEqual({ title: "[retracted]", tombstoned: true, reason: "erasure request" })
    // One transaction, one timestamp: the helper orders the two events by kind.
    expect(await events(sourceId)).toEqual(["purged", "retracted"])
  })

  it("a revision that committed while the retraction waited for the lock is erased too", async () => {
    const id = identity()
    const v1 = await indexed(id, "first take")
    const sourceId = v1.sourceId ?? ""
    const late = `${WORD} late personal data ${randomUUID()}`
    // The retraction's transaction is open (its now() is fixed) when another
    // connection commits a new revision; only then does the retraction lock the source.
    await inTenant(async (tx) => {
      await tx.execute(sql`select now()`)
      const up = await upsert({ source: id, revision: { text: late } })
      expect(up.outcome).toBe("accepted")
      return klForget(deps(tx), { id: sourceId, reason: "erasure request" })
    })
    const [left] = await rows<{ revisions: number; late: number; jobs: number }>(sql`
      select
        (select count(*)::int from source_revisions where source_id = ${sourceId}::uuid) as revisions,
        (select count(*)::int from source_revisions where content_text = ${late}) as late,
        (select count(*)::int from ingestion_jobs where source_id = ${sourceId}::uuid) as jobs
    `)
    expect(left).toEqual({ revisions: 0, late: 0, jobs: 0 })
  })

  it("a repeated delivery does not bring a retracted source back; an admin's allowResurrect does", async () => {
    const id = identity()
    const v1 = await indexed(id, "said once")
    const sourceId = v1.sourceId ?? ""
    await inTenant(async (tx) => klForget(deps(tx), { id: sourceId }))
    await run()

    const again = await upsert({ source: id, revision: { text: `${WORD} said again` } })
    expect(again).toEqual({ outcome: "retracted", sourceId, materialId: null })
    expect(await materialsOf(sourceId)).toEqual([])
    await expect(
      upsert({ source: id, revision: { text: "x" }, allowResurrect: true }),
    ).rejects.toThrow(SourceInputError)

    const back = await upsert(
      { source: id, revision: { text: `${WORD} back again` }, allowResurrect: true },
      ACTOR,
      ADMIN,
    )
    expect(back.outcome).toBe("accepted")
    await run()
    expect(await visible(await materialsOf(sourceId))).toHaveLength(1)
    expect(await events(sourceId)).toContain("resurrected")
  })

  it("bringing a source back keeps only the new revision", async () => {
    const id = identity()
    const v1 = await indexed(id, "old words")
    const sourceId = v1.sourceId ?? ""
    const [old] = await materialsOf(sourceId)
    await inTenant(async (tx) => klForget(deps(tx), { id: sourceId }))
    const back = await upsert(
      { source: id, revision: { text: `${WORD} new words` }, allowResurrect: true },
      ACTOR,
      ADMIN,
    )
    expect(back.outcome).toBe("accepted")
    await run()
    await run()
    const now = await materialsOf(sourceId)
    expect(now).not.toContain(old)
    expect(now).toHaveLength(1)
    expect(await visible(now)).toHaveLength(1)
  })

  it("bringing a source back with the same text stores it again", async () => {
    const id = identity()
    const text = `${WORD} same words ${randomUUID()}`
    const v1 = await upsert({ source: id, revision: { text } })
    await run()
    const sourceId = v1.sourceId ?? ""
    await inTenant(async (tx) => klForget(deps(tx), { id: sourceId }))
    const back = await upsert(
      { source: id, revision: { text }, allowResurrect: true },
      ACTOR,
      ADMIN,
    )
    // Not "unchanged": the retracted revision is gone, so this delivery is a new one.
    expect(back.outcome).toBe("accepted")
    await run()
    await run()
    const now = await materialsOf(sourceId)
    expect(now).toHaveLength(1)
    expect(await visible(now)).toHaveLength(1)
  })

  it("a revision being indexed when its source is retracted is not published", async () => {
    const id = identity()
    const v1 = await upsert({ source: id, revision: { text: `${WORD} pending` } })
    if (v1.outcome !== "accepted") {
      throw new Error("expected accepted")
    }
    // The worker has claimed the job and is embedding when the retraction commits.
    let retracted = false
    const embedThenRetract = (texts: string[]) => {
      const vectors = texts.map(() => unit)
      return okAsync(vectors).andThen((v) =>
        ResultAsync.fromSafePromise(
          inTenant(async (tx) => klForget(deps(tx), { id: v1.sourceId })).then(() => {
            retracted = true
            return v
          }),
        ),
      )
    }
    const warn = console.warn
    console.warn = () => undefined
    try {
      await runIngestionTick(
        { db, workerId: `test-${randomUUID()}`, tenants: [TENANT], embed: embedThenRetract },
        50,
      )
    } finally {
      console.warn = warn
    }
    expect(retracted).toBe(true)
    expect(await leftOf(v1.sourceId, [v1.materialId ?? ""])).toEqual({
      revisions: 0,
      materials: 0,
      chunks: 0,
      cards: 0,
      jobs: 0,
    })
    const current = await rows<{ current: string | null; tombstoned: boolean }>(
      sql`select current_revision_id as current, tombstoned_at is not null as tombstoned from knowledge_sources where id = ${v1.sourceId}::uuid`,
    )
    expect(current[0]).toEqual({ current: null, tombstoned: true })
  })

  it("retraction is idempotent; an unknown source is not retracted", async () => {
    const v1 = await indexed(identity(), "twice")
    const first = await inTenant(async (tx) => klForget(deps(tx), { id: v1.sourceId ?? "" }))
    const second = await inTenant(async (tx) => klForget(deps(tx), { id: v1.sourceId ?? "" }))
    expect(second).toMatchObject({
      retracted: true,
      tombstonedAt: (first as { tombstonedAt: string }).tombstonedAt,
    })
    const unknown = await inTenant(async (tx) =>
      klForget(deps(tx), { id: "no-such", sourceType: "meeting", connectionId: "conn-a" }),
    )
    expect(unknown).toEqual({ id: "no-such", retracted: false })
  })

  it("kl_forget refuses a source revision's material, and still deletes a plain one", async () => {
    const v1 = await indexed(identity(), "owned material")
    const [m] = await materialsOf(v1.sourceId ?? "")
    await expect(inTenant(async (tx) => klForget(deps(tx), { id: m ?? "" }))).rejects.toThrow(
      `belongs to source ${v1.sourceId}; retract the source instead`,
    )
    const plain = await inTenant(async (tx) => {
      const res = await tx.execute(
        sql`insert into materials (title, source, status) values ('plain', 'manual', 'embedded') returning id::text as id`,
      )
      return (res.rows[0] as { id: string }).id
    })
    const removed = await inTenant(async (tx) => klForget(deps(tx), { id: plain }))
    expect(removed).toMatchObject({ id: plain, removed: true })
  })

  describe("kl_set_source_availability", () => {
    const setAvailable = async (
      id: ReturnType<typeof identity>,
      available: boolean,
      actor = ACTOR,
      scopes = WRITE,
    ) =>
      inTenant(async (tx) =>
        klSetSourceAvailability(deps(tx, actor, scopes), {
          ...id,
          available,
          reason: "file moved",
        }),
      )

    it("hides and brings back a source, for its owner or an admin only", async () => {
      const id = identity()
      const v1 = await indexed(id, "repository file")
      const ms = await materialsOf(v1.sourceId ?? "")
      expect(await visible(ms)).toHaveLength(1)

      expect(await setAvailable(id, false)).toEqual({ outcome: "updated" })
      expect(await visible(ms)).toEqual([])
      expect(await setAvailable(id, false)).toEqual({ outcome: "unchanged" })
      expect(await setAvailable(id, true, OTHER)).toEqual({ outcome: "not_found" })
      expect(await setAvailable({ ...id, externalId: "unknown" }, true)).toEqual({
        outcome: "not_found",
      })
      expect(await setAvailable(id, true)).toEqual({ outcome: "updated" })
      expect(await visible(ms)).toHaveLength(1)
      expect(await setAvailable(id, false, OTHER, ADMIN)).toEqual({ outcome: "updated" })
      expect(await events(v1.sourceId ?? "")).toEqual(["unavailable", "available", "unavailable"])
    })

    it("kl_get_material reads a hidden source's material as not found, a superseded one as found", async () => {
      const id = identity()
      const v1 = await indexed(id, "first draft")
      await indexed(id, "second draft")
      const [old, current] = await materialsOf(v1.sourceId ?? "")
      const read = async (materialId: string) =>
        inTenant(async (tx) =>
          klGetMaterial(deps(tx, ACTOR, WRITE), { id: materialId }).then(
            (m) => `found ${m.id}`,
            (error: unknown) => String(error),
          ),
        )
      const missing = await read(randomUUID())
      expect(missing).toBe("Error: kl_get_material: not found")
      // A superseded revision stays readable: history mode cites it.
      expect(await read(old ?? "")).toBe(`found ${old}`)
      expect(await read(current ?? "")).toBe(`found ${current}`)
      await setAvailable(id, false)
      expect(await read(current ?? "")).toBe(missing)
      expect(await read(old ?? "")).toBe(missing)
      await setAvailable(id, true)
      expect(await read(current ?? "")).toBe(`found ${current}`)
      await inTenant(async (tx) => klForget(deps(tx), { id: v1.sourceId ?? "" }))
      expect(await read(current ?? "")).toBe(missing)
    })

    it("a new revision makes an unavailable source answer again; a retracted one stays not_found", async () => {
      const id = identity()
      const v1 = await indexed(id, "before the move")
      await setAvailable(id, false)
      await indexed(id, "after the move")
      expect(await visible(await materialsOf(v1.sourceId ?? ""))).toHaveLength(1)

      await inTenant(async (tx) => klForget(deps(tx), { id: v1.sourceId ?? "" }))
      expect(await setAvailable(id, true)).toEqual({ outcome: "not_found" })
    })
  })
})
