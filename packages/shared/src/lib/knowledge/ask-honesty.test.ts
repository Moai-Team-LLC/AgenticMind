// oxlint-disable node/no-process-env
// oxlint-disable-next-line import/no-unassigned-import -- side-effect import; must run before settings
import "@agenticmind/shared/lib/knowledge/_test-env"
import type { Database, Transaction } from "@agenticmind/shared/database/client"
import type { AskProps } from "@agenticmind/shared/lib/knowledge/ask"
import type {
  completeKnowledge,
  completeKnowledgeJson,
  embedKnowledgeText,
  KnowledgeAiError,
} from "@agenticmind/shared/lib/knowledge/llm"
import type { Citation } from "@agenticmind/shared/lib/knowledge/synth"

import { createClient, withTenant } from "@agenticmind/shared/database/client"
import { storeAnswer } from "@agenticmind/shared/database/query/knowledge/answer-cache"
import { upsertCards } from "@agenticmind/shared/database/query/knowledge/cards"
import { EMBEDDING_DIMENSIONS } from "@agenticmind/shared/database/schema/knowledge/_config"
import { hashQuestion } from "@agenticmind/shared/lib/knowledge/answer-cache-keys"
import { ask } from "@agenticmind/shared/lib/knowledge/ask"
import { nopBlobStore } from "@agenticmind/shared/lib/knowledge/blobstore"
import { ingestText } from "@agenticmind/shared/lib/knowledge/ingest"
import { sql } from "drizzle-orm"
import { errAsync, okAsync, ResultAsync } from "neverthrow"
import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"

/**
 * kl_ask_global against a real Postgres, with the model edge faked: the answer
 * is written in the question's language on every synthesis path (chunk sources,
 * a card, no sources at all), a cached answer to a question in another language
 * is not served, and an answer whose configured faithfulness judge gave no
 * verdict is `unverified` and never cached — while a deployment without the judge
 * answers exactly as before.
 */

const DB_URL = process.env.DATABASE_URL ?? ""

/** A unit vector: e0 for the corpus, (e0 + ek)/√2 for question k — each question
 * still finds the one passage, but no two questions share a cache row by cosine. */
const vec = (k: number): number[] =>
  Array.from({ length: EMBEDDING_DIMENSIONS }, (_v, i) =>
    k === 0 ? (i === 0 ? 1 : 0) : i === 0 || i === k ? Math.SQRT1_2 : 0,
  )

const embedAs =
  (k: number): typeof embedKnowledgeText =>
  () =>
    okAsync<number[], KnowledgeAiError>(vec(k))

type Prompt = { system: string; user: string }

/** A synthesis model that answers `reply` and keeps every prompt it was given. */
const fakeModel = (reply: string) => {
  const prompts: Prompt[] = []
  const complete = ((p: Prompt) => {
    prompts.push({ system: p.system, user: p.user })
    return okAsync<string, KnowledgeAiError>(reply)
  }) as unknown as typeof completeKnowledge
  return { prompts, complete }
}

const aiError = (message: string): KnowledgeAiError => {
  return { type: "ai_error", message, originalError: null }
}

/** A JSON judge returning `reply` (ok or err), counting its calls. */
const fakeJudge = (reply: () => ResultAsync<unknown, KnowledgeAiError>) => {
  let calls = 0
  const completeJson = (() => {
    calls += 1
    return reply()
  }) as unknown as typeof completeKnowledgeJson
  return { completeJson, calls: () => calls }
}

const BODY_RU = "Экспорт отчёта занимает десять минут."
const ANSWER_RU = "Экспорт отчёта занимает десять минут [1]."

describe.skipIf(DB_URL === "")("kl_ask_global answers honestly (real Postgres)", () => {
  const TENANT = randomUUID()
  const CARD_TENANT = randomUUID()
  /** Two passages, so the contested-sources check has something to compare. */
  const JUDGE_TENANT = randomUUID()
  const TENANTS = [TENANT, CARD_TENANT, JUDGE_TENANT]
  const materials: string[] = []
  let db: Database
  let materialId = ""

  const ingestInto = async (tenant: string, text: string): Promise<string> => {
    const out = await withTenant(db, tenant, async (tx) =>
      ingestText({
        tx,
        blobStore: nopBlobStore,
        title: "Планёрка",
        text,
        cardsEnabled: false,
        budgetMs: 10_000,
        embed: (texts: string[]) => okAsync(texts.map(() => vec(0))),
      }),
    )
    const id = out._unsafeUnwrap().materialId
    materials.push(id)
    return id
  }

  const askIn = async (tenant: string, props: Omit<AskProps, "tx">) => {
    const res = await withTenant(db, tenant, async (tx: Transaction) => ask({ tx, ...props }))
    if (res.isErr()) {
      throw new Error(res.error.message)
    }
    return res.value
  }

  const cachedRows = async (question: string): Promise<number> => {
    const res = await db.execute(
      sql`select count(*)::int as n from answer_cache where tenant_id = ${TENANT}::uuid and question_hash = ${hashQuestion(question)}`,
    )
    return (res.rows[0] as { n: number }).n
  }

  beforeAll(async () => {
    db = createClient(DB_URL)
    materialId = await ingestInto(TENANT, BODY_RU)
    await ingestInto(JUDGE_TENANT, BODY_RU)
    await ingestInto(JUDGE_TENANT, "Экспорт отчёта за квартал занимает двадцать минут.")
    const cardMaterial = await ingestInto(CARD_TENANT, "Експорт звіту триває десять хвилин.")
    const carded = await withTenant(db, CARD_TENANT, async (tx) =>
      upsertCards({
        tx,
        materialId: cardMaterial,
        items: [
          {
            kind: "fact",
            subjectType: "process",
            subjectValue: "експорт звіту",
            predicate: "триває",
            value: "десять хвилин",
            body: "Експорт звіту триває десять хвилин.",
            confidence: 0.9,
            embedding: vec(0),
          },
        ],
      }),
    )
    expect(carded.isOk()).toBe(true)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    for (const id of materials) {
      await db.execute(sql`delete from materials where id = ${id}::uuid`)
    }
    for (const t of TENANTS) {
      await db.execute(sql`delete from answer_cache where tenant_id = ${t}::uuid`)
      await db.execute(sql`delete from ask_telemetry where tenant_id = ${t}::uuid`)
      await db.execute(sql`delete from ingestion_jobs where tenant_id = ${t}::uuid`)
      await db.execute(sql`delete from knowledge_corpus where tenant_id = ${t}::uuid`)
    }
    await (db as unknown as { $client: { end: () => Promise<void> } }).$client.end()
  })

  describe("the answer's language reaches every synthesis path", () => {
    it("a Russian question over passages: synth", async () => {
      const model = fakeModel(ANSWER_RU)
      const answer = await askIn(TENANT, {
        question: "Сколько занимает экспорт отчёта?",
        embed: embedAs(1),
        complete: model.complete,
      })
      expect(answer.servedBy).toBe("synth")
      expect(model.prompts).toHaveLength(1)
      expect(model.prompts[0]?.system).toContain("Answer in Russian.")
      expect(model.prompts[0]?.user).toContain("Answer in Russian.")
    })

    it("a Ukrainian question answered from a card: card_synth", async () => {
      const model = fakeModel("Експорт звіту триває десять хвилин [1].")
      const answer = await askIn(CARD_TENANT, {
        question: "Скільки триває експорт звіту?",
        cardsEnabled: true,
        embed: embedAs(2),
        complete: model.complete,
      })
      expect(answer.servedBy).toBe("card_synth")
      expect(model.prompts[0]?.system).toContain("Answer in Ukrainian.")
      expect(model.prompts[0]?.user).toContain("Answer in Ukrainian.")
    })

    it("a Russian question with nothing to cite: the abstention", async () => {
      const model = fakeModel("В источниках этого нет.")
      // A source type no material has: retrieval finds nothing, in any tenant.
      const answer = await askIn(TENANT, {
        question: "Кто ведёт бюджет на рекламу?",
        scope: { sourceTypes: [`absent_${randomUUID().slice(0, 8)}`] },
        embed: embedAs(3),
        complete: model.complete,
      })
      expect(answer.abstained).toBe(true)
      expect(model.prompts[0]?.user).toContain("Sources: (none")
      expect(model.prompts[0]?.system).toContain("Answer in Russian.")
      expect(model.prompts[0]?.user).toContain("Answer in Russian.")
    })

    it("an answer cached for an English question is not served to a Russian one", async () => {
      const english = "How long does the report export take?"
      const citation = {
        number: 1,
        materialId,
        chunkId: randomUUID(),
        title: "Планёрка",
        snippet: BODY_RU,
        score: 1,
      } as unknown as Citation
      const stored = await withTenant(db, TENANT, async (tx) =>
        storeAnswer({
          tx,
          entry: {
            questionHash: hashQuestion(english),
            questionText: english,
            questionEmbedding: vec(4),
            answerText: "The report export takes ten minutes [1].",
            citations: [citation],
            sourceMaterialIds: [materialId],
            sourceFingerprint: "test",
            answerModel: "test",
          },
        }),
      )
      expect(stored.isOk()).toBe(true)

      // Control: the row is live — the English question itself is served from it.
      const control = fakeModel("unused")
      const fromCache = await askIn(TENANT, {
        question: english,
        cacheEnabled: true,
        embed: embedAs(4),
        complete: control.complete,
      })
      expect(fromCache.servedBy).toBe("cache")
      expect(control.prompts).toHaveLength(0)

      // Same embedding (multilingual cosine match), another language: synthesised.
      const model = fakeModel(ANSWER_RU)
      const answer = await askIn(TENANT, {
        question: "Сколько длится экспорт отчёта?",
        cacheEnabled: true,
        embed: embedAs(4),
        complete: model.complete,
      })
      expect(answer.servedBy).not.toBe("cache")
      expect(answer.answer).toBe(ANSWER_RU)
      expect(model.prompts[0]?.user).toContain("Answer in Russian.")
    })
  })

  describe("review of #142: a short Cyrillic question naming a product", () => {
    const storeEnglish = async (english: string, k: number) => {
      const citation = {
        number: 1,
        materialId,
        chunkId: randomUUID(),
        title: "Планёрка",
        snippet: BODY_RU,
        score: 1,
      } as unknown as Citation
      const stored = await withTenant(db, TENANT, async (tx) =>
        storeAnswer({
          tx,
          entry: {
            questionHash: hashQuestion(english),
            questionText: english,
            questionEmbedding: vec(k),
            answerText: "They decided to deploy the brain from main [1].",
            citations: [citation],
            sourceMaterialIds: [materialId],
            sourceFingerprint: "test",
            answerModel: "test",
          },
        }),
      )
      expect(stored.isOk()).toBe(true)
    }

    it("is answered in Russian (the prompt says so)", async () => {
      const model = fakeModel(ANSWER_RU)
      const answer = await askIn(TENANT, {
        question: "Что решили по AgenticMind?",
        embed: embedAs(5),
        complete: model.complete,
      })
      expect(answer.servedBy).toBe("synth")
      expect(model.prompts[0]?.system).toContain("Answer in Russian.")
      expect(model.prompts[0]?.user).toContain("Answer in Russian.")
    })

    it("never gets the answer cached for an English question", async () => {
      const english = "What was decided about AgenticMind?"
      await storeEnglish(english, 6)

      // Control: the row is live — the English question itself is served from it.
      const control = fakeModel("unused")
      const fromCache = await askIn(TENANT, {
        question: english,
        cacheEnabled: true,
        embed: embedAs(6),
        complete: control.complete,
      })
      expect(fromCache.servedBy).toBe("cache")
      expect(control.prompts).toHaveLength(0)

      // Same embedding, Cyrillic questions: one detected Russian, one whose
      // language no word decides. Neither may get the English answer.
      for (const question of ["Что решили по AgenticMind?", "Дедлайн по AgenticMind?"]) {
        const model = fakeModel(ANSWER_RU)
        const answer = await askIn(TENANT, {
          question,
          cacheEnabled: true,
          embed: embedAs(6),
          complete: model.complete,
        })
        expect(answer.servedBy, question).not.toBe("cache")
        expect(answer.answer, question).toBe(ANSWER_RU)
        expect(model.prompts, question).toHaveLength(1)
      }
    })
  })

  describe("review of #142: the judges stop at the request deadline", () => {
    /** Both JSON judges (entailment, contested sources) hang until aborted. */
    const hangingJudges = () => {
      const seen: { purpose: string; signal?: AbortSignal }[] = []
      const completeJson = ((p: { purpose: string; abortSignal?: AbortSignal }) => {
        seen.push({ purpose: p.purpose, signal: p.abortSignal })
        return ResultAsync.fromPromise(
          new Promise<never>((_resolve, reject) => {
            p.abortSignal?.addEventListener("abort", () => {
              reject(new Error(`${p.purpose} aborted`))
            })
          }),
          (e) => aiError(String(e)),
        )
      }) as unknown as typeof completeKnowledgeJson
      return { completeJson, seen }
    }
    const judged = async (k: number, question: string, extra: Partial<AskProps>) =>
      askIn(JUDGE_TENANT, {
        question,
        faithfulnessTierB: true,
        contestedSources: true,
        embed: embedAs(k),
        complete: fakeModel(ANSWER_RU).complete,
        ...extra,
      })

    it("both judges hang: aborted before the deadline, the answer is unverified", async () => {
      const judges = hangingJudges()
      const started = Date.now()
      const answer = await judged(20, "Сколько идёт экспорт отчёта у нас?", {
        completeJson: judges.completeJson,
        deadline: started + 2500,
      })
      const elapsed = Date.now() - started
      expect(elapsed).toBeLessThan(2500)
      expect(answer.status).toBe("unverified")
      expect(judges.seen.map((j) => j.purpose).toSorted()).toEqual([
        "contested sources",
        "faithfulness entailment",
      ])
      expect(judges.seen.every((j) => j.signal?.aborted === true)).toBe(true)
    })

    it("the contested-sources check shares the judge cap (no deadline given)", async () => {
      const judges = hangingJudges()
      const answer = await judged(21, "Сколько занимает экспорт отчёта сейчас?", {
        completeJson: judges.completeJson,
        judgeTimeoutMs: 50,
      })
      expect(answer.status).toBe("unverified")
      expect(judges.seen).toHaveLength(2)
      expect(judges.seen.every((j) => j.signal?.aborted === true)).toBe(true)
    })

    it("no time left before the deadline: the judges are not started, unverified", async () => {
      const judges = hangingJudges()
      const answer = await judged(22, "Сколько длится экспорт отчёта обычно?", {
        completeJson: judges.completeJson,
        deadline: Date.now(),
      })
      expect(judges.seen).toHaveLength(0)
      expect(answer.status).toBe("unverified")
    })
  })

  describe("a configured judge that gives no verdict leaves the answer unverified", () => {
    const tierB = async (k: number, question: string, extra: Partial<AskProps>) =>
      askIn(TENANT, {
        question,
        cacheEnabled: true,
        faithfulnessTierB: true,
        embed: embedAs(k),
        complete: fakeModel(ANSWER_RU).complete,
        ...extra,
      })

    it("the judge call fails (model unavailable): unverified, not cached", async () => {
      const question = "Сколько минут идёт экспорт отчёта?"
      const judge = fakeJudge(() => errAsync(aiError("404 no provider serves this model")))
      const answer = await tierB(10, question, { completeJson: judge.completeJson })
      expect(judge.calls()).toBe(1)
      expect(answer.status).toBe("unverified")
      expect(answer.semanticGroundedness).toBeUndefined()
      expect(await cachedRows(question)).toBe(0)
    })

    it("the judge hangs: aborted at the timeout, unverified, not cached", async () => {
      const question = "Долго ли выполняется экспорт отчёта?"
      let signal: AbortSignal | undefined
      const completeJson = ((p: { abortSignal?: AbortSignal }) => {
        signal = p.abortSignal
        return ResultAsync.fromPromise(
          new Promise<never>((_resolve, reject) => {
            p.abortSignal?.addEventListener("abort", () => {
              reject(new Error("judge aborted"))
            })
          }),
          (e) => aiError(String(e)),
        )
      }) as unknown as typeof completeKnowledgeJson
      const answer = await tierB(11, question, { completeJson, judgeTimeoutMs: 50 })
      expect(signal?.aborted).toBe(true)
      expect(answer.status).toBe("unverified")
      expect(await cachedRows(question)).toBe(0)
    })

    it("the judge answers but judges no claim: unverified, not cached", async () => {
      const question = "Какова длительность экспорта отчёта?"
      const judge = fakeJudge(() => okAsync({ verdicts: [] }))
      const answer = await tierB(12, question, { completeJson: judge.completeJson })
      expect(answer.status).toBe("unverified")
      expect(await cachedRows(question)).toBe(0)
    })

    it("the judge replies with JSON of the wrong shape (real helper, wire stubbed): unverified", async () => {
      const question = "За сколько проходит экспорт отчёта?"
      let wire = 0
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        wire += 1
        return Response.json({
          id: "j1",
          object: "chat.completion",
          created: 0,
          model: "stub",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: '{"verdicts":"all fine"}' },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        })
      })
      // A non-OpenAI judge family takes the prompted-JSON path; the schema check
      // rejects the reply after the call.
      const answer = await tierB(13, question, { chatModel: "google/gemini-2.5-flash" })
      expect(wire).toBe(1)
      expect(answer.status).toBe("unverified")
      expect(await cachedRows(question)).toBe(0)
    })

    it("control: the judge entails the claim — supported and cached", async () => {
      const question = "Сколько времени занимает экспорт отчёта?"
      const judge = fakeJudge(() => okAsync({ verdicts: [{ index: 0, verdict: "entailed" }] }))
      const answer = await tierB(14, question, { completeJson: judge.completeJson })
      expect(answer.status).toBe("supported")
      expect(answer.semanticGroundedness).toBe(1)
      expect(await cachedRows(question)).toBe(1)
    })

    it("control: without the judge the answer is supported and cached, as before", async () => {
      const question = "Сколько обычно занимает экспорт отчёта?"
      const judge = fakeJudge(() => errAsync(aiError("must not be called")))
      const answer = await askIn(TENANT, {
        question,
        cacheEnabled: true,
        embed: embedAs(15),
        complete: fakeModel(ANSWER_RU).complete,
        completeJson: judge.completeJson,
      })
      expect(judge.calls()).toBe(0)
      expect(answer.status).toBe("supported")
      expect(await cachedRows(question)).toBe(1)
    })
  })
})
