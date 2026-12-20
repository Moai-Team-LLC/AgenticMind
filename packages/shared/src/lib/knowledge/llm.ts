/**
 * Knowledge LLM adapter — a thin wrapper over the shared AI layer (`lib/ai`)
 * for the RAG / cards / graphrag pipeline. It exposes:
 *   - Embedder.Embed      → embedKnowledgeText / embedKnowledgeBatch
 *   - ChatCompleter.Complete → completeKnowledge (system + user)
 *   - CompleteJSON        → completeKnowledgeJson (zod-validated)
 *
 * Embeddings are produced by the pluggable EmbeddingsProvider (lib/ai/embeddings):
 * a zero-key in-process multilingual model by default, or any OpenAI-compatible
 * endpoint. Dimensionality is pinned to the DB schema constant.
 */

import type { LlmModel } from "@agenticmind/shared/lib/ai/model"
import type * as z from "zod"

import { EMBEDDING_DIMENSIONS } from "@agenticmind/shared/database/schema/knowledge/_config"
import { chatModel } from "@agenticmind/shared/lib/ai/chat"
import {
  configuredEmbeddingModelId,
  embeddingsProvider,
} from "@agenticmind/shared/lib/ai/embeddings"
import {
  DOCUMENT_INPUT_HEADERS,
  guardFlagsFrom,
} from "@agenticmind/shared/lib/knowledge/document-input"
import { providerFamily } from "@agenticmind/shared/lib/knowledge/judge-model"
import { isModelUnavailableError } from "@agenticmind/shared/lib/knowledge/model-unavailable"
import { addLlmUsage } from "@agenticmind/shared/lib/observability/llm-usage"
import { Attr, recordChildSpan, SpanKind } from "@agenticmind/shared/lib/observability/trace"
import { buildRetryOptions, withAbort } from "@agenticmind/shared/lib/retry"
import { parseZodSchema } from "@agenticmind/shared/lib/zod/parse"
import { aiSettings } from "@agenticmind/shared/settings/ai-settings"
import { generateText, Output } from "ai"
import { okAsync, ResultAsync } from "neverthrow"
import pRetry from "p-retry"

/** Embedding dimensionality for the knowledge corpus (pinned to the DB schema). */
export const KNOWLEDGE_EMBEDDING_DIMENSIONS = EMBEDDING_DIMENSIONS
/** Identifier of the configured embedding model — recorded on persisted rows
 * (`embedding_model`) so re-embeds and model swaps are auditable. */
export const KNOWLEDGE_EMBEDDING_MODEL = configuredEmbeddingModelId()
/** Default chat model for synthesis / extraction (OpenAI; override per provider). */
export const KNOWLEDGE_CHAT_MODEL: LlmModel = "gpt-4o"

export type KnowledgeAiError = {
  readonly type: "ai_error"
  readonly message: string
  readonly originalError: unknown
}

const aiError = (message: string, originalError: unknown): KnowledgeAiError => {
  return {
    type: "ai_error",
    message,
    originalError,
  }
}

/** Output-token ceiling fallback when the env default is skipped (SKIP_VALIDATION). */
const DEFAULT_MAX_OUTPUT_TOKENS = 4096

/** The shared retry policy, minus retries on a model the endpoint does not serve
 * (model-unavailable.ts): that answer does not change, so it fails at once. */
const chatRetryOptions = (purpose: string) => {
  const base = buildRetryOptions(purpose)
  return {
    ...base,
    onFailedAttempt: (context: { error: unknown; attemptNumber: number; retriesLeft: number }) => {
      if (isModelUnavailableError(context.error)) {
        console.warn(`${purpose}: the endpoint does not serve this model, not retrying`)
        return
      }
      base.onFailedAttempt(context)
    },
    shouldRetry: ({ error }: { error: unknown }): boolean => !isModelUnavailableError(error),
  }
}

/**
 * Emits a child LLM span carrying per-call token usage (Cost/FinOps, Layer 9),
 * using OpenInference attribute conventions. A no-op until an exporter is
 * registered, so it is safe on the hot path. Undefined usage fields are omitted.
 * The same usage also goes to the per-process accumulator (observability/llm-usage),
 * which a batch run such as the eval gate prints at the end.
 */
const recordLlmUsage = (
  name: string,
  modelId: string,
  usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number },
  startMs: number,
): void => {
  const attrs: Record<string, string | number> = { [Attr.LLM_MODEL]: modelId }
  if (usage.inputTokens !== undefined) {
    attrs[Attr.LLM_TOKEN_PROMPT] = usage.inputTokens
  }
  if (usage.outputTokens !== undefined) {
    attrs[Attr.LLM_TOKEN_COMPLETION] = usage.outputTokens
  }
  if (usage.totalTokens !== undefined) {
    attrs[Attr.LLM_TOKEN_TOTAL] = usage.totalTokens
  }
  recordChildSpan(name, SpanKind.LLM, startMs, Date.now(), attrs)
  addLlmUsage(modelId, usage)
}

/** Embeds a single text into an EMBEDDING_DIMENSIONS-dim vector. */
export const embedKnowledgeText = (
  text: string,
  purpose = "knowledge embed",
): ResultAsync<number[], KnowledgeAiError> =>
  ResultAsync.fromPromise(embeddingsProvider().embed(text, purpose), (error) =>
    aiError(`Failed to embed text for ${purpose}`, error),
  )

/**
 * Embeds a batch of texts, preserving input order. Returns [] for an empty
 * input (empty input is a no-op fast-path).
 */
export const embedKnowledgeBatch = (
  texts: string[],
  purpose = "knowledge embed batch",
): ResultAsync<number[][], KnowledgeAiError> => {
  if (texts.length === 0) {
    return okAsync<number[][], KnowledgeAiError>([])
  }
  return ResultAsync.fromPromise(embeddingsProvider().embedBatch(texts, purpose), (error) =>
    aiError(`Failed to embed batch for ${purpose}`, error),
  )
}

/** Completes a chat turn from a system + user prompt. */
export const completeKnowledge = (props: {
  system: string
  user: string
  model?: LlmModel
  /** Sampling temperature; defaults to 0 (deterministic) — an extractor or judge whose
   * output changes run-to-run cannot be calibrated. A caller that wants diversity opts in. */
  temperature?: number
  purpose?: string
}): ResultAsync<string, KnowledgeAiError> => {
  const purpose = props.purpose ?? "knowledge complete"
  return ResultAsync.fromPromise(
    pRetry(async () => {
      const start = Date.now()
      const { text, usage } = await generateText({
        model: chatModel(props.model ?? KNOWLEDGE_CHAT_MODEL),
        system: props.system,
        prompt: props.user,
        temperature: props.temperature ?? 0,
        maxOutputTokens: aiSettings.CHAT_MAX_OUTPUT_TOKENS ?? DEFAULT_MAX_OUTPUT_TOKENS,
      })
      recordLlmUsage("llm.complete", props.model ?? KNOWLEDGE_CHAT_MODEL, usage, start)
      return text
    }, chatRetryOptions(purpose)),
    (error) => aiError(`Failed to complete for ${purpose}`, error),
  )
}

/**
 * Tolerant parse of a JSON object out of a model reply — strips markdown fences and, if
 * the body is prose-wrapped, falls back to the first `{`…last `}` slice. For non-OpenAI
 * judges (e.g. a Gemini model routed via the gateway) that don't honor strict
 * responseFormat and may return fenced/prefixed JSON. Throws when no object is present.
 */
export const parseJsonObjectLoose = (raw: string): unknown => {
  let clean = raw.trim()
  if (clean.startsWith("```json")) {
    clean = clean.slice("```json".length)
  } else if (clean.startsWith("```")) {
    clean = clean.slice(3)
  }
  if (clean.endsWith("```")) {
    clean = clean.slice(0, -3)
  }
  clean = clean.trim()
  try {
    return JSON.parse(clean)
  } catch {
    const first = clean.indexOf("{")
    const last = clean.lastIndexOf("}")
    if (first !== -1 && last > first) {
      return JSON.parse(clean.slice(first, last + 1))
    }
    throw new Error("model reply contained no JSON object")
  }
}

/**
 * Completes a chat turn constrained to a zod schema (JSON mode). The `CompleteJSON`
 * capability used by graphrag / cards / qaplan extraction and the verify judges.
 *
 * OpenAI honors strict structured outputs (`responseFormat`); other families — notably a
 * decorrelated Gemini judge routed via the gateway — reject it and can return prose- or
 * fence-wrapped JSON, so the strict path would drop the schema and the judge would fail
 * closed (silently `{}`). For those, ask for JSON in the prompt and parse defensively;
 * the final `parseZodSchema` still enforces the schema either way.
 */
export const completeKnowledgeJson = <T>(props: {
  system: string
  user: string
  schema: z.ZodType<T>
  model?: LlmModel
  /** Sampling temperature; defaults to 0 (deterministic) — see completeKnowledge. */
  temperature?: number
  purpose?: string
  /**
   * The user turn is a document handed over as data (a transcript to extract
   * from), not a question. The gateway then tags an injection match instead of
   * refusing the call (AgenticGateway ADR-0005). Extraction calls only.
   */
  documentInput?: boolean
  /** Receives the guard flags the gateway returned for a document call (only when non-empty). */
  onGuardFlags?: (flags: string[]) => void
  /** Cancels the call and any pending retry. */
  abortSignal?: AbortSignal
}) => {
  const purpose = props.purpose ?? "knowledge complete json"
  const headers = props.documentInput === true ? { headers: { ...DOCUMENT_INPUT_HEADERS } } : {}
  const reportFlags = (responseHeaders: Record<string, string> | undefined): void => {
    const flags = guardFlagsFrom(responseHeaders)
    if (flags.length > 0) {
      props.onGuardFlags?.(flags)
    }
  }
  const model = props.model ?? KNOWLEDGE_CHAT_MODEL
  const temperature = props.temperature ?? 0
  const maxOutputTokens = aiSettings.CHAT_MAX_OUTPUT_TOKENS ?? DEFAULT_MAX_OUTPUT_TOKENS
  const nativeStructured = providerFamily(model) === "openai"
  return ResultAsync.fromPromise(
    pRetry(
      async (): Promise<unknown> => {
        const start = Date.now()
        if (nativeStructured) {
          const { output, usage, response } = await generateText({
            model: chatModel(model),
            system: props.system,
            prompt: props.user,
            temperature,
            output: Output.object({ schema: props.schema }),
            maxOutputTokens,
            abortSignal: props.abortSignal,
            ...headers,
          })
          recordLlmUsage("llm.complete.json", model, usage, start)
          reportFlags(response?.headers)
          return output
        }
        const { text, usage, response } = await generateText({
          model: chatModel(model),
          system: `${props.system}\n\nReturn a single valid JSON object only — no prose, no markdown fences.`,
          prompt: props.user,
          temperature,
          maxOutputTokens,
          abortSignal: props.abortSignal,
          ...headers,
        })
        recordLlmUsage("llm.complete.json", model, usage, start)
        reportFlags(response?.headers)
        return parseJsonObjectLoose(text)
      },
      withAbort(chatRetryOptions(purpose), props.abortSignal),
    ),
    (error) => aiError(`Failed to complete json for ${purpose}`, error),
  ).andThen((output) => parseZodSchema(props.schema, output))
}
