// oxlint-disable node/no-process-env
// oxlint-disable-next-line import/no-unassigned-import -- side-effect import; must run before settings
import "@agenticmind/shared/lib/knowledge/_test-env"
import type { Database, Transaction } from "@agenticmind/shared/database/client"

import { createClient, withTenant } from "@agenticmind/shared/database/client"
import { EMBEDDING_DIMENSIONS } from "@agenticmind/shared/database/schema/knowledge/_config"
import { createPostgresGraphStore } from "@agenticmind/shared/lib/knowledge/graphrag-postgres"
import { runIngestionTick } from "@agenticmind/shared/lib/knowledge/ingestion-runner"
import { setSourceAvailability } from "@agenticmind/shared/lib/knowledge/source-lifecycle"
import { upsertSource } from "@agenticmind/shared/lib/knowledge/source-upsert"
import { sql } from "drizzle-orm"
import { okAsync } from "neverthrow"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * Graph context for kl_ask_global (qaplan's multi-hop traversal) against a real
 * Postgres. A relation records no material it came from, so a path is offered
 * only while every entity on it is mentioned by a material retrieval may return:
 * relations only a superseded revision or an unavailable source carries leave the
 * answer with that content, not when the graph is rebuilt.
 */

const DB_URL = process.env.DATABASE_URL ?? ""

describe.skipIf(DB_URL === "")("graph context follows source visibility (real Postgres)", () => {
  const TENANT = randomUUID()
  const ACTOR = randomUUID()
  const SCOPES = ["knowledge:read", "knowledge:write", "knowledge:admin"]
  const sources: string[] = []
  const plain: string[] = []
  const entities: string[] = []
  let db: Database

  const unit = Array.from({ length: EMBEDDING_DIMENSIONS }, (_v, i) => (i === 0 ? 1 : 0))
  const inTenant = async <T>(fn: (tx: Transaction) => Promise<T>) => withTenant(db, TENANT, fn)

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
    await runIngestionTick(
      {
        db,
        workerId: `test-${randomUUID()}`,
        tenants: [TENANT],
        embed: (texts: string[]) => okAsync(texts.map(() => unit)),
      },
      50,
    )
    return out.materialId ?? ""
  }

  /** "<name> works at <company>", extracted from `materialId`; returns the person's name. */
  const worksAt = async (materialId: string) => {
    const name = `person-${randomUUID()}`
    const person = randomUUID().replaceAll("-", "")
    const company = randomUUID().replaceAll("-", "")
    entities.push(person, company)
    const entity = (entityId: string, canonicalName: string, ontologyType: string) => {
      return { entityId, canonicalName, type: "x", ontologyType, aliases: [], confidence: 0.9 }
    }
    const stored = await inTenant(async (tx) =>
      createPostgresGraphStore(tx).upsertExtraction({
        materialId,
        entities: [entity(person, name, "Person"), entity(company, `co-${name}`, "Organization")],
        relations: [
          {
            from: person,
            to: company,
            predicate: "works at",
            ontologyPredicate: "WORKS_AT",
            confidence: 0.9,
          },
        ],
        extractorVersion: "test",
      }),
    )
    expect(stored.isOk()).toBe(true)
    return name
  }

  const paths = async (name: string) =>
    inTenant(async (tx) => {
      const r = await createPostgresGraphStore(tx).multiHopQuery({
        startType: "Person",
        startName: name,
        hops: [{ predicate: "WORKS_AT", targetType: "Organization", targetName: "" }],
      })
      return r._unsafeUnwrap().length
    })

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
    for (const id of plain) {
      await db.execute(sql`delete from materials where id = ${id}::uuid`)
    }
    for (const id of entities) {
      await db.execute(sql`delete from kg_entities where entity_id = ${id}`)
    }
    await db.execute(sql`delete from knowledge_corpus where tenant_id = ${TENANT}::uuid`)
    await (db as unknown as { $client: { end: () => Promise<void> } }).$client.end()
  })

  it("a relation only a superseded revision carries is no longer offered", async () => {
    const externalId = `sup-${randomUUID()}`
    const old = await indexed(externalId, "Alice works at Acme")
    const name = await worksAt(old)
    // Control: offered while that revision is current.
    expect(await paths(name)).toBe(1)
    await indexed(externalId, "Alice left Acme")
    expect(await paths(name), "graph offered a superseded revision's relation").toBe(0)
  })

  it("a relation of an unavailable source is not offered, and is again once it is back", async () => {
    const externalId = `una-${randomUUID()}`
    const name = await worksAt(await indexed(externalId, "Bob works at Initech"))
    expect(await paths(name)).toBe(1)
    const set = async (available: boolean) =>
      inTenant(async (tx) =>
        setSourceAvailability(
          { tx, actorUuid: ACTOR, scopes: SCOPES },
          { connectionId: "default", sourceType: "doc", externalId },
          available,
          "file moved",
        ),
      )
    expect(await set(false)).toEqual({ outcome: "updated" })
    expect(await paths(name), "graph offered an unavailable source's relation").toBe(0)
    expect(await set(true)).toEqual({ outcome: "updated" })
    expect(await paths(name)).toBe(1)
  })

  it("a relation of a material without a source is offered as before", async () => {
    const id = await inTenant(async (tx) => {
      const res = await tx.execute(
        sql`insert into materials (title, source, status) values ('plain', 'manual', 'embedded') returning id::text as id`,
      )
      return (res.rows[0] as { id: string }).id
    })
    plain.push(id)
    expect(await paths(await worksAt(id))).toBe(1)
  })
})
