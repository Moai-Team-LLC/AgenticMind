// oxlint-disable node/no-process-env
// oxlint-disable-next-line import/no-unassigned-import -- side-effect import; must run before settings
import "@agenticmind/shared/lib/knowledge/_test-env"
import type { Database, Transaction } from "@agenticmind/shared/database/client"
import type { AskProps } from "@agenticmind/shared/lib/knowledge/ask"
import type {
  completeKnowledge,
  embedKnowledgeText,
  KnowledgeAiError,
} from "@agenticmind/shared/lib/knowledge/llm"

import { createClient, withTenant } from "@agenticmind/shared/database/client"
import { EMBEDDING_DIMENSIONS } from "@agenticmind/shared/database/schema/knowledge/_config"
import { hashQuestion } from "@agenticmind/shared/lib/knowledge/answer-cache-keys"
import { ask } from "@agenticmind/shared/lib/knowledge/ask"
import { nopBlobStore } from "@agenticmind/shared/lib/knowledge/blobstore"
import { ingestText } from "@agenticmind/shared/lib/knowledge/ingest"
import { sql } from "drizzle-orm"
import { okAsync } from "neverthrow"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * Review of mind-sync#1: mind-sync stores when each day's spending, meals and
 * meetings happened (kl_ingest `occurredAt`), but nothing read it for a question
 * typed by a person — Brand OS passes no `period` — so "сколько я потратил 13–15
 * ноября?" was answered from whatever ranked highest. Against a real Postgres,
 * with the model edge faked: the period the question names puts the material
 * dated inside it into the prompt, ahead of a better-ranked one from October.
 */

const DB_URL = process.env.DATABASE_URL ?? ""

/** e0, or (e0 + ek)/√2: a passage at e0 outranks one at k for a query at e0. */
const vec = (k: number): number[] =>
  Array.from({ length: EMBEDDING_DIMENSIONS }, (_v, i) =>
    k === 0 ? (i === 0 ? 1 : 0) : i === 0 || i === k ? Math.SQRT1_2 : 0,
  )
const embedQuery: typeof embedKnowledgeText = () => okAsync<number[], KnowledgeAiError>(vec(0))

type Prompt = { system: string; user: string }
const fakeModel = (reply: string) => {
  const prompts: Prompt[] = []
  const complete = ((p: Prompt) => {
    prompts.push({ system: p.system, user: p.user })
    return okAsync<string, KnowledgeAiError>(reply)
  }) as unknown as typeof completeKnowledge
  return { prompts, complete }
}

/** No date words in the bodies: only the event date can tell them apart. */
const OCTOBER = "Такси до аэропорта: тридцать евро."
const NOVEMBER = "Кофе в кафе у дома: четыре евро."

describe.skipIf(DB_URL === "")("kl_ask_global reads the period a question names", () => {
  const TENANT = randomUUID()
  const materials: string[] = []
  let db: Database

  const ingestDated = async (text: string, occurredAt: string, k: number) => {
    const out = await withTenant(db, TENANT, async (tx) =>
      ingestText({
        tx,
        blobStore: nopBlobStore,
        title: "Траты дня",
        text,
        occurredAt,
        cardsEnabled: false,
        budgetMs: 10_000,
        embed: (texts: string[]) => okAsync(texts.map(() => vec(k))),
      }),
    )
    materials.push(out._unsafeUnwrap().materialId)
  }

  const askIn = async (props: Omit<AskProps, "tx">) => {
    const res = await withTenant(db, TENANT, async (tx: Transaction) => ask({ tx, ...props }))
    if (res.isErr()) {
      throw new Error(res.error.message)
    }
    return res.value
  }

  beforeAll(async () => {
    db = createClient(DB_URL)
    await ingestDated(OCTOBER, "2026-10-02T12:00:00.000Z", 0)
    await ingestDated(NOVEMBER, "2026-11-13T12:00:00.000Z", 5)
  })

  afterAll(async () => {
    for (const id of materials) {
      await db.execute(sql`delete from materials where id = ${id}::uuid`)
    }
    await db.execute(sql`delete from answer_cache where tenant_id = ${TENANT}::uuid`)
    await db.execute(sql`delete from ask_telemetry where tenant_id = ${TENANT}::uuid`)
    await db.execute(sql`delete from ingestion_jobs where tenant_id = ${TENANT}::uuid`)
    await db.execute(sql`delete from knowledge_corpus where tenant_id = ${TENANT}::uuid`)
    await (db as unknown as { $client: { end: () => Promise<void> } }).$client.end()
  })

  it("control: a question naming no period gets the best-ranked passage", async () => {
    const model = fakeModel("Тридцать евро [1].")
    const answer = await askIn({
      question: "Сколько я потратил?",
      topK: 1,
      embed: embedQuery,
      complete: model.complete,
    })
    const user = model.prompts[0]?.user ?? ""
    expect(user).toContain(OCTOBER)
    expect(user).not.toContain(NOVEMBER)
    // The event date already reached the prompt (source-refs); retrieval ignored it.
    expect(user).toContain("{occurred 2026-10-02}")
    expect(user).not.toContain("The question asks about")
    expect(answer.inferredPeriod).toBeUndefined()
  })

  it("«13–15 ноября» puts the passage dated 13 November into the prompt, first", async () => {
    const question = "Сколько я потратил 13–15 ноября?"
    const model = fakeModel("Четыре евро [1].")
    const answer = await askIn({
      question,
      topK: 1,
      cacheEnabled: true,
      embed: embedQuery,
      complete: model.complete,
    })
    const user = model.prompts[0]?.user ?? ""
    expect(user).toContain(NOVEMBER)
    expect(user).not.toContain(OCTOBER)
    expect(user).toContain("{occurred 2026-11-13}")
    expect(user).toContain("The question asks about 2026-11-13 to 2026-11-15 (UTC).")
    expect(answer.inferredPeriod).toEqual({
      from: "2026-11-13T00:00:00.000Z",
      to: "2026-11-15T23:59:59.999Z",
    })
    // The cache cannot tell 13 from 14 November by cosine: neither read nor written.
    const rows = await db.execute(
      sql`select count(*)::int as n from answer_cache where tenant_id = ${TENANT}::uuid and question_hash = ${hashQuestion(question)}`,
    )
    expect((rows.rows[0] as { n: number }).n).toBe(0)
  })

  it("a preference, not a filter: with room, the October passage follows", async () => {
    const model = fakeModel("Четыре евро [1].")
    await askIn({
      question: "Сколько я потратил 13 ноября?",
      topK: 5,
      embed: embedQuery,
      complete: model.complete,
    })
    const user = model.prompts[0]?.user ?? ""
    expect(user.indexOf(NOVEMBER)).toBeGreaterThan(-1)
    expect(user.indexOf(OCTOBER)).toBeGreaterThan(user.indexOf(NOVEMBER))
  })

  it("a period the caller passed wins over the one in the words", async () => {
    const model = fakeModel("Тридцать евро [1].")
    const answer = await askIn({
      question: "Сколько я потратил 13–15 ноября?",
      topK: 1,
      scope: { period: { from: "2026-10-01T00:00:00.000Z", to: "2026-10-31T23:59:59.999Z" } },
      embed: embedQuery,
      complete: model.complete,
    })
    const user = model.prompts[0]?.user ?? ""
    expect(user).toContain(OCTOBER)
    expect(user).not.toContain("The question asks about")
    expect(answer.inferredPeriod).toBeUndefined()
  })
})
