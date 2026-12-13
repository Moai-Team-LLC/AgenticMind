/**
 * /ask pipeline orchestration. Glues the pieces together:
 * query variants → embed → answer-cache lookup → hybrid retrieval (chunks
 * vector+BM25 blended, recency-boosted) + knowledge cards prepended → prompt →
 * chat → citation parsing → best-effort cache store. Env/DB-coupled; the pure
 * sub-pieces (synth core, blend, recency, cache keys) are unit-tested.
 */

import type { Transaction } from "@agenticmind/shared/database/client"
import type { CardHit } from "@agenticmind/shared/database/query/knowledge/cards"
import type { KnowledgeHit } from "@agenticmind/shared/database/query/knowledge/chunks"
import type { RetrievalScope } from "@agenticmind/shared/database/query/knowledge/retrievable"
import type { LlmModel } from "@agenticmind/shared/lib/ai/model"
import type { AnswerLanguage } from "@agenticmind/shared/lib/knowledge/answer-language"
import type { AnswerPolicy } from "@agenticmind/shared/lib/knowledge/answer-policy"
import type { HybridWeights } from "@agenticmind/shared/lib/knowledge/blend"
import type {
  ContestedFact,
  ContestedSourceInput,
} from "@agenticmind/shared/lib/knowledge/contested-sources"
import type { EntailmentClaim } from "@agenticmind/shared/lib/knowledge/faithfulness-entailment"
import type { QuestionPeriod } from "@agenticmind/shared/lib/knowledge/question-period"
import type { RecencyConfig } from "@agenticmind/shared/lib/knowledge/recency"
import type {
  Answer,
  Citation,
  GraphContextRow,
  CallerContext,
  Source,
} from "@agenticmind/shared/lib/knowledge/synth"

import {
  lookupAnswer,
  storeAnswer,
} from "@agenticmind/shared/database/query/knowledge/answer-cache"
import { recordAskTelemetry } from "@agenticmind/shared/database/query/knowledge/ask-telemetry"
import { searchCards, searchCardsBm25 } from "@agenticmind/shared/database/query/knowledge/cards"
import { searchChunks, searchChunksBm25 } from "@agenticmind/shared/database/query/knowledge/chunks"
import { getMaterial } from "@agenticmind/shared/database/query/knowledge/materials"
import {
  fingerprintSources,
  hashQuestion,
} from "@agenticmind/shared/lib/knowledge/answer-cache-keys"
import {
  answerLanguageKey,
  detectAnswerLanguage,
  fixedAnswer,
} from "@agenticmind/shared/lib/knowledge/answer-language"
import { evaluatePolicy, policyReviewStatus } from "@agenticmind/shared/lib/knowledge/answer-policy"
import {
  deriveAnswerStatus,
  restsOnlyOnStaleSources,
} from "@agenticmind/shared/lib/knowledge/answer-status"
import { blendHybrid, clamp01, defaultHybridWeights } from "@agenticmind/shared/lib/knowledge/blend"
import {
  classifyComplexity,
  modelForComplexity,
} from "@agenticmind/shared/lib/knowledge/complexity"
import {
  buildContestedUser,
  CONTESTED_SYSTEM,
  contestedResponseSchema,
  toContestedFacts,
} from "@agenticmind/shared/lib/knowledge/contested-sources"
import {
  scoreFaithfulness,
  supportedClaims,
  ungroundedFigures,
  ungroundedQuotes,
  weaklyAttributedClaims,
} from "@agenticmind/shared/lib/knowledge/faithfulness"
import {
  aggregateEntailment,
  buildEntailmentUser,
  ENTAILMENT_SYSTEM,
  entailmentResponseSchema,
  judgedClaimCount,
} from "@agenticmind/shared/lib/knowledge/faithfulness-entailment"
import { detectOutputLeak, redactPii } from "@agenticmind/shared/lib/knowledge/guard"
import {
  checkJudgeGeneratorDecorrelation,
  resolveJudgeModel,
} from "@agenticmind/shared/lib/knowledge/judge-model"
import {
  completeKnowledge,
  completeKnowledgeJson,
  embedKnowledgeText,
} from "@agenticmind/shared/lib/knowledge/llm"
import {
  CARD_WEIGHT_BOOST,
  RETRIEVAL_MIN_CONFIDENCE,
} from "@agenticmind/shared/lib/knowledge/ontology"
import { inferQuestionPeriod } from "@agenticmind/shared/lib/knowledge/question-period"
import { boost, defaultRecencyConfig } from "@agenticmind/shared/lib/knowledge/recency"
import { rerankPairs } from "@agenticmind/shared/lib/knowledge/rerank"
import { annotateOrigins } from "@agenticmind/shared/lib/knowledge/source-refs"
import { applyTrust } from "@agenticmind/shared/lib/knowledge/source-trust"
import { queryVariants } from "@agenticmind/shared/lib/knowledge/stopwords"
import {
  buildPromptWithGraphContext,
  buildSystemPromptWithContext,
  classifyServedBy,
  DEFAULT_TOP_K,
  MAX_CARD_SOURCES,
  MAX_GRAPH_CONTEXT_ROWS,
  parseCitations,
  SERVED_BY_CACHE,
  SOURCE_ORIGIN_CARD,
  SOURCE_ORIGIN_CHUNK,
} from "@agenticmind/shared/lib/knowledge/synth"
import {
  Attr,
  recordChildSpan,
  setInput,
  setOutput,
  SpanKind,
  withSpan,
} from "@agenticmind/shared/lib/observability/trace"
import { aiSettings } from "@agenticmind/shared/settings/ai-settings"
import { okAsync, ResultAsync } from "neverthrow"

export type AskError = { readonly type: "ask_error"; readonly message: string }
const askError = (message: string): AskError => {
  return { type: "ask_error", message }
}

export type AskProps = {
  tx: Transaction
  question: string
  /** Asker id, recorded on the telemetry row (nullable). */
  memberId?: string | null
  memberContext?: CallerContext | null
  cardsEnabled?: boolean
  cacheEnabled?: boolean
  /** Narrows retrieval of passages and cards (contract 1.12.0 mode / sourceTypes / period). */
  scope?: RetrievalScope
  topK?: number
  chatModel?: LlmModel
  /** Hybrid vector/BM25 fusion weights; defaults to the engine default. Tunable per corpus. */
  hybridWeights?: HybridWeights
  /** Recency-boost config applied to chunk scores; defaults to the engine default. Tunable. */
  recencyConfig?: RecencyConfig
  /** Rerank pool size (top-N kept by the cross-encoder); defaults to topK. */
  rerankTopN?: number
  /** Optional Tier-2 graph-context provider (best-effort). */
  graphContext?: (question: string, queryEmbedding: number[]) => Promise<GraphContextRow[]>
  /** Tier-B faithfulness: run the semantic-entailment judge (one extra LLM call).
   * Default off — the structural Tier-A signals are always computed for free. */
  faithfulnessTierB?: boolean
  /** Contested-sources detection: run a judge pass that surfaces facts where the
   * retrieved sources disagree (one extra LLM call). Default off. */
  contestedSources?: boolean
  /** Eval-harvest: persist the raw question on the telemetry row so signalled real
   * queries can be replayed by the tuner. Default off (privacy: hash-only). */
  evalHarvest?: boolean
  /** Answer policy (KNOWLEDGE_ANSWER_POLICY): enforce a groundedness floor / flag
   * conflicted answers for review. Unset = no enforcement (today's behaviour). */
  answerPolicy?: AnswerPolicy
  /** Redact PII from the answer + citation snippets. Default on (only `false`
   * disables) — leaking PII is a defect, not a feature. */
  piiRedaction?: boolean
  /** Cap on the judge phase (Tier-B entailment and the contested-sources check,
   * which run together): past it the answer is `unverified` (default
   * TIER_B_JUDGE_TIMEOUT_MS). The request deadline can shorten it further. */
  judgeTimeoutMs?: number
  /** When the answer must be back, in epoch ms (default: ASK_BUDGET_MS after the
   * ask starts). The judges get what is left of it, minus JUDGE_DEADLINE_MARGIN_MS,
   * so a hung judge yields an `unverified` answer in time rather than a client
   * timeout. */
  deadline?: number
  /** Overrides for tests: the model edge (embed, synthesis, JSON judges). */
  embed?: typeof embedKnowledgeText
  complete?: typeof completeKnowledge
  completeJson?: typeof completeKnowledgeJson
}

/** Cap on the judge phase, retries included: the Tier-B entailment call and the
 * contested-sources check share one abort signal. Past it both are aborted and
 * the answer is `unverified` instead of waiting on a hung endpoint. */
export const TIER_B_JUDGE_TIMEOUT_MS = 8000

/** Default time from the start of an ask to its deadline. Synthesis takes 3–13 s
 * in production, so the judges keep most of their cap; a client that allows
 * 25 s for kl_ask_global (Brand OS) gets the answer — `unverified` at worst —
 * before it gives up. */
export const ASK_BUDGET_MS = 20_000

/** Kept free after the judges for the answer policy, the cache write, the
 * telemetry row and the MCP response. */
export const JUDGE_DEADLINE_MARGIN_MS = 1500

/** How long the judges may take when they start at `now`: the cap, or what is
 * left before the deadline minus the margin, whichever is shorter (never < 0). */
export const judgeBudgetMs = (
  deadline: number,
  now: number,
  cap: number = TIER_B_JUDGE_TIMEOUT_MS,
): number => Math.max(0, Math.min(cap, deadline - now - JUDGE_DEADLINE_MARGIN_MS))

/** The model edge of one ask: the real helpers unless a test overrides them. */
const modelEdge = (props: AskProps) => {
  return {
    embed: props.embed ?? embedKnowledgeText,
    complete: props.complete ?? completeKnowledge,
    completeJson: props.completeJson ?? completeKnowledgeJson,
  }
}

/**
 * The answer cache, minus a hit stored for a question in another script or answer
 * language: its cosine stage matches a question across languages (the embeddings
 * are multilingual), and that answer is not in this question's language. Keyed on
 * the script too, so a Latin question's answer never reaches a Cyrillic question
 * whose language stayed undetected (answerLanguageKey).
 */
const lookupAnswerInLanguage = async (input: Parameters<typeof lookupAnswer>[0]) => {
  const key = answerLanguageKey(input.question)
  const cached = await lookupAnswer(input)
  return cached.map((hit) =>
    hit !== null && answerLanguageKey(hit.questionText) === key ? hit : null,
  )
}

type MatMeta = { title: string; updatedAt: Date | null; lifecycle: string; trustTier: number }

const resolveMeta = async (
  tx: Transaction,
  materialId: string,
  cache: Map<string, MatMeta>,
): Promise<MatMeta> => {
  const cached = cache.get(materialId)
  if (cached !== undefined) {
    return cached
  }
  const res = await getMaterial({ tx, id: materialId })
  const meta: MatMeta =
    res.isOk() && res.value !== null
      ? {
          title: res.value.title,
          updatedAt: res.value.updatedAt,
          lifecycle: res.value.lifecycle,
          trustTier: res.value.trustTier,
        }
      : { title: "", updatedAt: null, lifecycle: "active", trustTier: 0 }
  cache.set(materialId, meta)
  return meta
}

/** Decorate chunk hits with title + recency- and trust-weighted score, sorted + renumbered. */
const decorate = async (
  tx: Transaction,
  hits: KnowledgeHit[],
  cache: Map<string, MatMeta>,
  cfg: RecencyConfig,
): Promise<Source[]> => {
  const sources: Source[] = []
  for (const h of hits) {
    const meta = await resolveMeta(tx, h.materialId, cache)
    sources.push({
      number: 0,
      chunkId: h.chunkId,
      materialId: h.materialId,
      title: meta.title,
      body: h.body,
      score: applyTrust(boost(h.score, meta.updatedAt, cfg), meta.lifecycle, meta.trustTier),
      updatedAt: meta.updatedAt,
      origin: SOURCE_ORIGIN_CHUNK,
      lifecycle: meta.lifecycle,
      trustTier: meta.trustTier,
    })
  }
  sources.sort((a, b) => b.score - a.score)
  for (const [i, s] of sources.entries()) {
    s.number = i + 1
  }
  return sources
}

/** Hybrid-blend cards (with CardWeightBoost), return up to MAX_CARD_SOURCES as Sources. */
const fetchCardSources = async (
  props: AskProps,
  queryEmbedding: number[],
  variants: string[],
  cache: Map<string, MatMeta>,
): Promise<Source[]> => {
  const pool = Math.max(MAX_CARD_SOURCES, Math.min((props.topK ?? DEFAULT_TOP_K) * 2, 20))
  const w = props.hybridWeights ?? defaultHybridWeights()
  const vec = await searchCards({
    tx: props.tx,
    queryEmbedding,
    limit: pool,
    minConfidence: RETRIEVAL_MIN_CONFIDENCE,
    scope: props.scope,
  })
  const bm = await searchCardsBm25({
    tx: props.tx,
    query: props.question,
    variants,
    limit: pool,
    minConfidence: RETRIEVAL_MIN_CONFIDENCE,
    scope: props.scope,
  })
  const byId = new Map<string, { hit: CardHit; score: number }>()
  if (vec.isOk()) {
    for (const h of vec.value) {
      byId.set(h.cardId, { hit: h, score: w.vector * clamp01(h.score) * CARD_WEIGHT_BOOST })
    }
  }
  if (bm.isOk()) {
    for (const h of bm.value) {
      const add = w.bm25 * clamp01(h.score) * CARD_WEIGHT_BOOST
      const existing = byId.get(h.cardId)
      if (existing !== undefined) {
        existing.score += add
      } else {
        byId.set(h.cardId, { hit: h, score: add })
      }
    }
  }
  if (byId.size === 0) {
    return []
  }
  const ranked = [...byId.values()].toSorted((a, b) => b.score - a.score).slice(0, MAX_CARD_SOURCES)

  const out: Source[] = []
  for (const { hit, score } of ranked) {
    const meta = await resolveMeta(props.tx, hit.materialId, cache)
    out.push({
      number: 0,
      chunkId: hit.cardId, // Overload: card id in the chunk-id slot for the prompt path
      materialId: hit.materialId,
      title: meta.title,
      body: hit.body,
      score: applyTrust(score, meta.lifecycle, meta.trustTier),
      updatedAt: meta.updatedAt,
      origin: SOURCE_ORIGIN_CARD,
      spanStart: hit.spanStart,
      spanEnd: hit.spanEnd,
      confidence: hit.confidence,
      lifecycle: meta.lifecycle,
      trustTier: meta.trustTier,
    })
  }
  return out
}

/** Scrubs PII (email/phone/card/SSN/IPv4) from the answer text + each citation
 * snippet — unless redaction is explicitly disabled. Pure; reuses the shared
 * `redactPii` detector. Default on (only `enabled === false` skips it). */
const maybeRedactAnswerPii = (
  enabled: boolean | undefined,
  answerText: string,
  citations: Citation[],
): { answerText: string; citations: Citation[] } => {
  if (enabled === false) {
    return { answerText, citations }
  }
  return {
    answerText: redactPii(answerText).redacted,
    citations: citations.map((c) => {
      const r = redactPii(c.snippet)
      return r.found.length > 0 ? { ...c, snippet: r.redacted } : c
    }),
  }
}

/** Best-effort graph-context prelude: resolves the optional GraphRAG provider,
 * capped and fail-soft (a graph failure never fails the answer). Returns [] when
 * no provider is wired (the default). Extracted from runAsk to keep its branch
 * count under the complexity ceiling. */
const resolveGraphContext = async (
  props: AskProps,
  question: string,
  queryVec: number[],
): Promise<GraphContextRow[]> => {
  if (props.graphContext === undefined) {
    return []
  }
  try {
    const rows = await props.graphContext(question, queryVec)
    return rows.slice(0, MAX_GRAPH_CONTEXT_ROWS)
  } catch (error) {
    console.warn(`ask: graph context failed: ${String(error)}`)
    return []
  }
}

/**
 * The period the question names in its own words ("траты 13–15 ноября", "в
 * ноябре", "вчера"; question-period.ts), unless the caller set one in the scope.
 */
const periodOf = (props: AskProps, question: string, startedAt: number): QuestionPeriod | null =>
  props.scope?.period?.from !== undefined || props.scope?.period?.to !== undefined
    ? null
    : inferQuestionPeriod(question, new Date(startedAt))

/** Hybrid retrieval over passages under `scope`: vector + BM25, fused. */
const retrievePassages = async (
  props: AskProps,
  query: { question: string; variants: string[]; embedding: number[]; pool: number },
  scope: RetrievalScope | undefined,
): Promise<KnowledgeHit[]> => {
  const vectorHits = await searchChunks({
    tx: props.tx,
    queryEmbedding: query.embedding,
    limit: query.pool,
    scope,
  })
  if (vectorHits.isErr()) {
    throw askError(`search: ${vectorHits.error.message}`)
  }
  const bm25 = await searchChunksBm25({
    tx: props.tx,
    query: query.question,
    variants: query.variants,
    limit: query.pool,
    scope,
  })
  const bm25Hits = bm25.isOk() ? bm25.value : []
  const fused = blendHybrid(
    vectorHits.value,
    bm25Hits,
    props.hybridWeights ?? defaultHybridWeights(),
  )
  return fused.map((f) => {
    return { ...f.hit, score: f.fusedScore }
  })
}

/** Items of both lists once each (by key), the better-scored copy kept. */
const unionBy = <T extends { score: number }>(a: T[], b: T[], key: (x: T) => string): T[] => {
  const byKey = new Map<string, T>()
  for (const x of [...a, ...b]) {
    const seen = byKey.get(key(x))
    if (seen === undefined || x.score > seen.score) {
      byKey.set(key(x), x)
    }
  }
  return [...byKey.values()]
}

/**
 * Passages (and, with cards on, cards) retrieved under `period` on their own, so
 * sources dated inside the period the question names reach the prompt even when
 * better-ranked sources from other dates would fill it. Empty without a period.
 */
const retrieveInPeriod = async (
  props: AskProps,
  query: { question: string; variants: string[]; embedding: number[]; pool: number },
  period: QuestionPeriod | null,
  matCache: Map<string, MatMeta>,
): Promise<{ hits: KnowledgeHit[]; cards: Source[] }> => {
  if (period === null) {
    return { hits: [], cards: [] }
  }
  const scope: RetrievalScope = { ...props.scope, period }
  const hits = await retrievePassages(props, query, scope)
  const cards =
    props.cardsEnabled === true
      ? await fetchCardSources({ ...props, scope }, query.embedding, query.variants, matCache)
      : []
  return { hits, cards }
}

/**
 * Narrows the pool to the top-K the synthesiser sees, by cross-encoder relevance
 * (fused order when the reranker fails). Sources of `preferred` materials — dated
 * inside the period the question names — come first, in rank order.
 */
const rankSources = async (
  props: AskProps,
  question: string,
  pool: Source[],
  topK: number,
  preferred: ReadonlySet<string>,
): Promise<{ sources: Source[]; used: boolean; latencyMs?: number }> => {
  let ranked = pool
  let used = false
  let latencyMs: number | undefined
  if (pool.length > topK) {
    const started = Date.now()
    const pairs = pool.map((s) => {
      return { body: s.body, item: s }
    })
    // With a period, rank them all: the in-period ones are kept from anywhere.
    const topN = preferred.size > 0 ? pairs.length : (props.rerankTopN ?? topK)
    const r = await rerankPairs({ query: question, pairs, topN }).match(
      (out) => {
        return { items: out.map((p) => p.item), used: true }
      },
      () => {
        return { items: pairs.map((p) => p.item), used: false }
      },
    )
    ranked = r.items
    used = r.used
    latencyMs = Date.now() - started
  }
  const ordered =
    preferred.size === 0
      ? ranked
      : [
          ...ranked.filter((s) => preferred.has(s.materialId)),
          ...ranked.filter((s) => !preferred.has(s.materialId)),
        ]
  return { sources: ordered.slice(0, topK), used, latencyMs }
}

const runAsk = async (props: AskProps): Promise<Answer> => {
  const question = props.question.trim()
  if (question === "") {
    throw askError("empty question")
  }
  const topK = props.topK !== undefined && props.topK > 0 ? props.topK : DEFAULT_TOP_K
  const t0 = Date.now()
  const phases: { phase: string; ms: number }[] = []
  const mark = (phase: string, since: number): void => {
    phases.push({ phase, ms: Date.now() - since })
  }

  let ts = Date.now()
  // The answer's language comes from the question's words (answer-language.ts).
  const language = detectAnswerLanguage(question)
  // A period named in the question (soft: preferred sources, not a filter). The
  // cache is skipped then: its cosine match does not tell 13 from 14 November.
  const period = periodOf(props, question, t0)
  const cacheOn = props.cacheEnabled === true && period === null
  const variants = queryVariants(question)
  const embedQuery = variants.length > 0 ? variants.join(" ") : question
  const edge = modelEdge(props)
  const embedded = await edge.embed(embedQuery)
  if (embedded.isErr()) {
    throw askError(`embed: ${embedded.error.message}`)
  }
  const queryVec = embedded.value
  mark("embed", ts)

  // Tier-1: answer-cache lookup (best-effort early return).
  ts = Date.now()
  if (cacheOn) {
    const cached = await lookupAnswerInLanguage({
      tx: props.tx,
      question,
      queryEmbedding: queryVec,
    })
    if (cached.isOk() && cached.value !== null) {
      mark("cache_hit", ts)
      // Cached answers always carry >=1 citation (the store gate); recompute the
      // pure Tier-A faithfulness signals so a cache hit is indistinguishable from
      // a fresh answer to the caller.
      const faith = scoreFaithfulness(
        cached.value.answerText,
        cached.value.citations,
        cached.value.citations.length,
      )
      const cachedStaleOnly = restsOnlyOnStaleSources(cached.value.citations)
      const cachedUngroundedFigs = ungroundedFigures(
        cached.value.answerText,
        cached.value.citations.map((c) => c.snippet ?? ""),
      )
      const cachedWeakAttribution = weaklyAttributedClaims(
        cached.value.answerText,
        cached.value.citations,
      )
      const cachedUngroundedQuotes = ungroundedQuotes(
        cached.value.answerText,
        cached.value.citations.map((c) => c.snippet ?? ""),
      )
      const cachedAnswer: Answer = {
        answer: cached.value.answerText,
        citations: cached.value.citations,
        retrievalMs: Date.now() - t0,
        generationMs: 0,
        model: cached.value.answerModel,
        servedBy: SERVED_BY_CACHE,
        phases,
        groundedness: faith.groundedness,
        unsupportedClaims: faith.unsupportedClaims,
        abstained: faith.abstained,
        status: deriveAnswerStatus({
          groundedness: faith.groundedness,
          abstained: faith.abstained,
          staleSourcesOnly: cachedStaleOnly,
          ungroundedFigures: cachedUngroundedFigs,
          weaklyAttributedClaims: cachedWeakAttribution,
          ungroundedQuotes: cachedUngroundedQuotes,
        }),
        staleSourcesOnly: cachedStaleOnly,
        ungroundedFigures: cachedUngroundedFigs,
        weaklyAttributedClaims: cachedWeakAttribution,
        ungroundedQuotes: cachedUngroundedQuotes,
      }
      return applyAnswerPolicy(cachedAnswer, props.answerPolicy, language)
    }
    if (cached.isErr()) {
      console.warn(`ask: cache lookup failed: ${cached.error.message}`)
    }
  }
  mark("cache_miss", ts)

  // Hybrid retrieval over chunks.
  ts = Date.now()
  const retrieveStartMs = ts
  const pool = Math.max(topK, Math.min(topK * 3, 30))
  const query = { question, variants, embedding: queryVec, pool }
  const matCache = new Map<string, MatMeta>()
  const inPeriod = await retrieveInPeriod(props, query, period, matCache)
  const hits = unionBy(
    await retrievePassages(props, query, props.scope),
    inPeriod.hits,
    (h) => h.chunkId,
  )
  let sources = await decorate(
    props.tx,
    hits,
    matCache,
    props.recencyConfig ?? defaultRecencyConfig(),
  )

  // Tier-1: prepend knowledge cards ahead of raw chunks.
  if (props.cardsEnabled === true) {
    const cardSources = unionBy(
      await fetchCardSources(props, queryVec, variants, matCache),
      inPeriod.cards,
      (c) => c.chunkId,
    )
    if (cardSources.length > 0) {
      sources = [...cardSources, ...sources]
    }
  }
  mark("retrieve", ts)

  // Reranker: narrow the retrieval pool to the top-K the synthesiser sees,
  // Ordered by cross-encoder relevance. Falls back to fused order on failure.
  ts = Date.now()
  const ranked = await rankSources(
    props,
    question,
    sources,
    topK,
    new Set([...inPeriod.hits, ...inPeriod.cards].map((x) => x.materialId)),
  )
  sources = ranked.sources
  const rerankUsed = ranked.used
  const rerankLatencyMs = ranked.latencyMs
  for (const [i, s] of sources.entries()) {
    s.number = i + 1
  }
  // Where each source's content comes from (repo, commit, environment, date, limits).
  // Best-effort: without it the answer is built as before.
  try {
    await annotateOrigins(props.tx, sources)
  } catch (error) {
    console.warn(`ask: source origins unavailable: ${String(error)}`)
  }
  mark("rerank", ts)
  recordChildSpan("retrieve", SpanKind.RETRIEVER, retrieveStartMs, Date.now(), {
    [Attr.RETRIEVAL_DOC_COUNT]: sources.length,
  })

  // Tier-2: optional graph-context prelude (best-effort).
  const graphContext = await resolveGraphContext(props, question, queryVec)

  const retrievalMs = Date.now() - t0
  // Adaptive model routing: simple fact-lookups go to the cheap/fast model,
  // Multi-part / comparative / long questions to the flagship. Caller override wins.
  const model = props.chatModel ?? modelForComplexity(classifyComplexity(question))
  const system = buildSystemPromptWithContext(props.memberContext ?? null, language)
  ts = Date.now()
  const completion = await edge.complete({
    system,
    user: buildPromptWithGraphContext(question, sources, graphContext, language, period),
    model,
    purpose: "knowledge ask",
  })
  if (completion.isErr()) {
    throw askError(`chat: ${completion.error.message}`)
  }
  const generationMs = Date.now() - ts
  mark("synth", ts)
  recordChildSpan("synthesize", SpanKind.LLM, ts, ts + generationMs, {
    [Attr.LLM_MODEL]: model,
  })

  // Output guard: a grounded answer must never echo the system prompt. On a
  // Leak we drop the answer (and its citations) for a safe fallback.
  ts = Date.now()
  let answerText = completion.value
  const leak = detectOutputLeak(answerText, system)
  if (leak.leaked) {
    console.warn(`ask: output leak blocked (${leak.reason})`)
    answerText = fixedAnswer("unsafe", language)
  }
  let citations = leak.leaked ? [] : parseCitations(answerText, sources)
  // Output PII redaction (default on): the answer + citation snippets must never
  // leak raw PII (email/phone/card/SSN/IPv4) even when a source contains it.
  // Applied before caching, so cached answers are clean too. Opt out per
  // deployment (KNOWLEDGE_PII_REDACTION=false) when raw contact info is intended.
  const redacted = maybeRedactAnswerPii(props.piiRedaction, answerText, citations)
  answerText = redacted.answerText
  citations = redacted.citations
  mark("output_filter", ts)

  // Tier-A faithfulness: structural groundedness + abstention, computed from the
  // already-parsed citations (no extra LLM call, no added latency).
  const faith = scoreFaithfulness(answerText, citations, sources.length)
  // Tier-B (flag-gated): semantic entailment of each cited claim against its own
  // snippet. Never fails the answer; a judge that is on but gives no verdict
  // makes a would-be `supported` answer `unverified` (and so never cached).
  // Decorrelate the verify judges from the generator (doctrine §1a): when a
  // CHAT_JUDGE_MODEL of a different family is configured, the judges run on it instead
  // of the answer model, so a same-family second pass does not co-sign its blind spots.
  const judgeModel = resolveJudgeModel(model, aiSettings.CHAT_JUDGE_MODEL)
  warnIfJudgeCorrelated(props, model, judgeModel, aiSettings.CHAT_JUDGE_MODEL)
  const { tierB, contestedFields } = await runJudges(
    props,
    { startedAt: t0, answerText, citations, sources, model: judgeModel },
    mark,
  )
  const tierBFields = tierB.fields
  const staleSourcesOnly = restsOnlyOnStaleSources(citations)
  // Deterministic numeric verbatim check (Tier-A): figures asserted but absent
  // from every cited snippet — a fabricated number escalates to needs_review.
  const ungroundedFigs = ungroundedFigures(
    answerText,
    citations.map((c) => c.snippet ?? ""),
  )
  // Deterministic citation-attribution check (Tier-A): a substantial cited claim
  // whose snippet shares no salient word — a mis-attributed citation.
  const weakAttribution = weaklyAttributedClaims(answerText, citations)
  // Deterministic quote check (Tier-A): a quoted phrase absent verbatim from sources.
  const ungroundedQuotesList = ungroundedQuotes(
    answerText,
    citations.map((c) => c.snippet ?? ""),
  )
  const status = deriveAnswerStatus({
    groundedness: faith.groundedness,
    semanticGroundedness: tierBFields.semanticGroundedness,
    contradictedClaims: tierBFields.contradictedClaims,
    contested: contestedFields.contested,
    abstained: faith.abstained,
    staleSourcesOnly,
    ungroundedFigures: ungroundedFigs,
    weaklyAttributedClaims: weakAttribution,
    ungroundedQuotes: ungroundedQuotesList,
    semanticVerificationFailed: tierB.failed,
  })

  // Tier-1 cache store — gated on quality. Done AFTER faithfulness/status so a
  // hallucinated or weakly-grounded answer is never cached and then served back
  // confidently + consistently (cache amplifies whatever it stores). Only a fully
  // `supported` answer (grounded, no conflict/contradiction/staleness) is cached.
  if (cacheOn && citations.length > 0 && status === "supported") {
    const updatedByMat = new Map<string, Date | null>()
    for (const s of sources) {
      updatedByMat.set(s.materialId, s.updatedAt)
    }
    const citedIds = [...new Set(citations.map((c) => c.materialId))]
    const fingerprint = fingerprintSources(
      citedIds.map((id) => {
        return { materialId: id, updatedAt: updatedByMat.get(id) ?? new Date(0) }
      }),
    )
    const stored = await storeAnswer({
      tx: props.tx,
      entry: {
        questionHash: hashQuestion(question),
        questionText: question,
        questionEmbedding: queryVec,
        answerText,
        citations,
        sourceMaterialIds: citedIds,
        sourceFingerprint: fingerprint,
        answerModel: model,
      },
    })
    if (stored.isErr()) {
      console.warn(`ask: cache store failed: ${stored.error.message}`)
    }
  }

  const answer: Answer = {
    answer: answerText,
    citations,
    retrievalMs,
    generationMs,
    model,
    servedBy: classifyServedBy(citations, sources),
    graphContextRows: graphContext.length,
    rerankUsed,
    rerankLatencyMs,
    phases,
    groundedness: faith.groundedness,
    unsupportedClaims: faith.unsupportedClaims,
    abstained: faith.abstained,
    ...tierBFields,
    ...contestedFields,
    status,
    staleSourcesOnly,
    ungroundedFigures: ungroundedFigs,
    weaklyAttributedClaims: weakAttribution,
    ungroundedQuotes: ungroundedQuotesList,
    ...(period === null ? {} : { inferredPeriod: period }),
  }
  return applyAnswerPolicy(answer, props.answerPolicy, language)
}

/**
 * Applies the configured answer policy to a finished Answer. No policy → returned
 * unchanged. "block" → the answer is replaced by a refusal (citations dropped,
 * status downgraded to unsupported, abstained set); "review"/"allow" → text is
 * unchanged and the decision is attached for the trace.
 */
const applyAnswerPolicy = (
  answer: Answer,
  policy: AnswerPolicy | undefined,
  language: AnswerLanguage | null,
): Answer => {
  if (policy === undefined) {
    return answer
  }
  const decision = evaluatePolicy(policy, {
    status: answer.status ?? "supported",
    groundedness: answer.groundedness,
    semanticGroundedness: answer.semanticGroundedness,
  })
  if (decision.action === "block") {
    return {
      ...answer,
      answer: fixedAnswer("policy_block", language),
      citations: [],
      abstained: true,
      status: "unsupported",
      policy: decision,
    }
  }
  return {
    ...answer,
    status: policyReviewStatus(policy, decision, answer),
    policy: decision,
  }
}

/**
 * Contested-sources judge: one batched call asking whether any two retrieved
 * sources directly disagree on a fact, returning each side tagged with its source
 * title + date. Best-effort — returns `{}` when the flag is off, there are fewer
 * than two sources, or the judge call fails, so it spreads straight into the
 * Answer and never breaks the answer path.
 */
/**
 * Fail loud on a mis-decorrelated judge (doctrine §1a): if an operator configured a
 * distinct CHAT_JUDGE_MODEL but it still resolves to the generator's family, the second
 * pass co-signs the same blind spots — the seam looks "on" while decorrelation is not
 * real. An unset CHAT_JUDGE_MODEL is the intended honest-degraded path and is not warned;
 * a routed-but-unreachable foreign judge already surfaces via the per-call `isErr` warns.
 */
export const warnIfJudgeCorrelated = (
  judgeFlags: Pick<AskProps, "faithfulnessTierB" | "contestedSources">,
  generatorModel: LlmModel,
  judgeModel: LlmModel,
  configuredJudge: string | undefined,
): void => {
  const judgesWillRun =
    judgeFlags.faithfulnessTierB === true || judgeFlags.contestedSources === true
  if (!judgesWillRun || configuredJudge === undefined || configuredJudge.length === 0) {
    return
  }
  const decorr = checkJudgeGeneratorDecorrelation(generatorModel, judgeModel)
  if (!decorr.decorrelated) {
    console.warn(`ask: judge decorrelation OFF — ${decorr.reason}`)
  }
}

const contestedSourcesCheck = async (
  props: AskProps,
  sources: readonly Source[],
  model: LlmModel,
  abortSignal: AbortSignal,
): Promise<{ contested?: ContestedFact[] }> => {
  if (props.contestedSources !== true || sources.length < 2) {
    return {}
  }
  if (abortSignal.aborted) {
    console.warn("ask: contested-sources check skipped, no time left before the deadline")
    return {}
  }
  const inputs: ContestedSourceInput[] = sources.map((s) => {
    return {
      number: s.number,
      title: s.title,
      body: s.body,
      updatedAt: s.updatedAt,
      ...(s.lifecycle !== undefined ? { lifecycle: s.lifecycle } : {}),
    }
  })
  const res = await modelEdge(props).completeJson({
    system: CONTESTED_SYSTEM,
    user: buildContestedUser(inputs),
    schema: contestedResponseSchema,
    model,
    purpose: "contested sources",
    abortSignal,
  })
  if (res.isErr()) {
    console.warn(`ask: contested-sources check failed: ${res.error.message}`)
    return {}
  }
  const contested = toContestedFacts(res.value, inputs)
  return contested.length > 0 ? { contested } : {}
}

/**
 * The Tier-B entailment judge and the contested-sources check, run together under
 * one signal bounded by the request deadline (judgeBudgetMs): a hung judge costs
 * the cap at most, never the client's whole budget. With no time left the signal
 * is already aborted, so neither judge is started.
 */
const runJudges = async (
  props: AskProps,
  answer: {
    startedAt: number
    answerText: string
    citations: readonly Citation[]
    sources: readonly Source[]
    model: LlmModel
  },
  mark: (phase: string, since: number) => void,
): Promise<{ tierB: TierBResult; contestedFields: { contested?: ContestedFact[] } }> => {
  const since = Date.now()
  const budget = judgeBudgetMs(
    props.deadline ?? answer.startedAt + ASK_BUDGET_MS,
    since,
    props.judgeTimeoutMs ?? TIER_B_JUDGE_TIMEOUT_MS,
  )
  const signal = budget > 0 ? AbortSignal.timeout(budget) : AbortSignal.abort()
  const [tierB, contestedFields] = await Promise.all([
    tierBFaithfulness(props, answer.answerText, answer.citations, answer.model, signal),
    // Contested-sources (flag-gated, best-effort): surface facts the retrieved
    // sources disagree on instead of silently trusting the recency-preferred one.
    contestedSourcesCheck(props, answer.sources, answer.model, signal),
  ])
  if (props.faithfulnessTierB === true || props.contestedSources === true) {
    mark("judge", since)
  }
  return { tierB, contestedFields }
}

type TierBResult = {
  fields: { semanticGroundedness?: number; contradictedClaims?: string[] }
  /** The judge was on and had claims to judge, but gave no verdict. */
  failed: boolean
}

const TIER_B_SKIPPED: TierBResult = { fields: {}, failed: false }

/**
 * Tier-B entailment judge: pairs each citation-bearing claim with its cited
 * snippet text and asks the judge model, in one batched call, whether each claim
 * is entailed by its own snippet. Never fails the answer. Skipped (no fields, not
 * failed) when the flag is off or there are no cited claims — the status is then
 * exactly what Tier-A gives. With the flag on, a call that errors, times out,
 * returns an unparsable reply or judges no claim is `failed`: nothing was
 * verified, and the status says so instead of reading as checked.
 */
const tierBFaithfulness = async (
  props: AskProps,
  answerText: string,
  citations: readonly Citation[],
  model: LlmModel,
  abortSignal: AbortSignal,
): Promise<TierBResult> => {
  if (props.faithfulnessTierB !== true) {
    return TIER_B_SKIPPED
  }
  const snippetByNumber = new Map(citations.map((c) => [c.number, c.snippet]))
  const claims: EntailmentClaim[] = supportedClaims(answerText, citations).map((c) => {
    return {
      claim: c.claim,
      snippets: c.citedNumbers
        .map((n) => snippetByNumber.get(n))
        .filter((s): s is string => s !== undefined && s !== ""),
    }
  })
  if (claims.length === 0) {
    return TIER_B_SKIPPED
  }
  if (abortSignal.aborted) {
    console.warn("ask: tier-b entailment skipped, no time left before the deadline: unverified")
    return { fields: {}, failed: true }
  }
  const res = await modelEdge(props).completeJson({
    system: ENTAILMENT_SYSTEM,
    user: buildEntailmentUser(claims),
    schema: entailmentResponseSchema,
    model,
    purpose: "faithfulness entailment",
    abortSignal,
  })
  if (res.isErr()) {
    console.warn(`ask: tier-b entailment failed, answer unverified: ${res.error.message}`)
    return { fields: {}, failed: true }
  }
  if (judgedClaimCount(claims, res.value.verdicts) === 0) {
    console.warn("ask: tier-b entailment judged no claim, answer unverified")
    return { fields: {}, failed: true }
  }
  return { fields: aggregateEntailment(claims, res.value.verdicts), failed: false }
}

/** `runAsk` wrapped in an OpenInference CHAIN span (a no-op until an exporter is
 * registered). Captures the question, answer, model, served-by, citation count,
 * and the phase timings as span events — the why-trace, portable to any OTel
 * backend (Phoenix / Langfuse / LangSmith). */
const runAskTraced = async (props: AskProps): Promise<Answer> =>
  withSpan("knowledge.ask", SpanKind.CHAIN, async (span) => {
    setInput(span, props.question)
    const answer = await runAsk(props)
    setOutput(span, answer.answer)
    span.setAttribute(Attr.LLM_MODEL, answer.model)
    span.setAttribute(Attr.SERVED_BY, answer.servedBy)
    span.setAttribute(Attr.CITATION_COUNT, answer.citations.length)
    span.setAttribute(Attr.RETRIEVAL_MS, answer.retrievalMs)
    span.setAttribute(Attr.GENERATION_MS, answer.generationMs)
    span.setAttribute(Attr.GROUNDEDNESS, answer.groundedness ?? 1)
    span.setAttribute(Attr.UNSUPPORTED_CLAIM_COUNT, answer.unsupportedClaims?.length ?? 0)
    span.setAttribute(Attr.ABSTAINED, answer.abstained ?? false)
    for (const phase of answer.phases ?? []) {
      span.addEvent(`phase.${phase.phase}`, { ms: phase.ms })
    }
    return answer
  })

/** Runs the full /ask pipeline for one question. */
export const ask = (props: AskProps): ResultAsync<Answer, AskError> =>
  ResultAsync.fromPromise(runAskTraced(props), (e) =>
    e !== null && typeof e === "object" && "type" in e && (e as AskError).type === "ask_error"
      ? (e as AskError)
      : askError(e instanceof Error ? e.message : String(e)),
  ).andThen((answer) =>
    // Best-effort telemetry write — a failure must never degrade the answer.
    // The row id flows back as `telemetryId` so /ask feedback can link to it.
    recordAskTelemetry({
      tx: props.tx,
      event: {
        memberId: props.memberId ?? null,
        questionHash: hashQuestion(props.question),
        questionText: props.evalHarvest === true ? props.question : null,
        servedBy: answer.servedBy,
        status: answer.status ?? null,
        retrievalMs: answer.retrievalMs,
        generationMs: answer.generationMs,
        model: answer.model,
        citationCount: answer.citations.length,
        answerChars: answer.answer.length,
        rerankUsed: answer.rerankUsed ?? false,
        rerankLatencyMs: answer.rerankLatencyMs ?? null,
        graphContextRows: answer.graphContextRows ?? 0,
        phases: answer.phases ?? [],
      },
    })
      .map((row): Answer => {
        return { ...answer, telemetryId: row.id }
      })
      .orElse((telemetryError) => {
        console.warn("[Knowledge] ask telemetry write failed", telemetryError)
        return okAsync<Answer, AskError>(answer)
      }),
  )
