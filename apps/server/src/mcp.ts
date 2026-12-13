/**
 * MCP streamable-HTTP handler — exposes the knowledge layer to external MCP
 * clients (Claude Desktop, Cursor, agents). Framework-agnostic: `mcp-handler`
 * produces a fetch handler `(Request) => Promise<Response>`, hosted by Bun in
 * index.ts. No Next.js — this is a headless service.
 *
 * Auth (withMcpAuth → verifyMcpAccess): the bearer must be a valid typ="mcp"
 * JWT (HS256 / AUTH_SECRET) whose jti is active in mcp_tokens. Fails CLOSED.
 * Per-token scopes drive least-privilege: read tools need knowledge:read
 * (endpoint-level), kl_signal needs knowledge:signal (enforced in the tool).
 */

import type { AnswerPolicy } from "@agenticmind/shared/lib/knowledge/answer-policy"
import type { McpToolDeps } from "@agenticmind/shared/lib/knowledge/mcp-tools"
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { z } from "zod"

import { withTenant } from "@agenticmind/shared/database/client"
import { checkMcpToken } from "@agenticmind/shared/database/query/knowledge/mcp-tokens"
import { DEFAULT_TENANT_ID } from "@agenticmind/shared/database/schema/knowledge/_tenant"
import { AUDIT_WRITE_SCOPE } from "@agenticmind/shared/lib/audit/hook-event"
import {
  parseAnswerPolicy,
  withProfileDefaults,
} from "@agenticmind/shared/lib/knowledge/answer-policy"
import {
  pendingFieldsIn,
  pendingFieldsMessage,
} from "@agenticmind/shared/lib/knowledge/contract-pending"
import {
  klAskGlobal,
  klAskGlobalInput,
  klGetMaterial,
  klGetMaterialInput,
  klGraphNeighbors,
  klGraphNeighborsInput,
  klSearch,
  klSearchInput,
  klSignal,
  klSignalInput,
  memForget,
  memForgetInput,
  memRecall,
  memRecallInput,
  memWrite,
  memWriteInput,
  klIngest,
  klIngestInput,
  klMaterialByKey,
  klMaterialByKeyInput,
  klCompileSkill,
  klCompileSkillInput,
  klForget,
  klForgetInput,
  klGetIngestionStatus,
  klReadSource,
  klSetSourceAvailability,
  klUpsertSource,
  hitlGet,
  hitlGetInput,
  hitlRequest,
  hitlRequestInput,
  hitlRespond,
  hitlRespondInput,
  MCP_CONTRACT_VERSION,
} from "@agenticmind/shared/lib/knowledge/mcp-tools"
import { resolveRetrievalParams } from "@agenticmind/shared/lib/knowledge/retrieval-params"
import {
  klGetIngestionStatusInput,
  klReadSourceInput,
  klSetSourceAvailabilityInput,
  klUpsertSourceInput,
} from "@agenticmind/shared/lib/knowledge/source-contract"
import { activeProfile } from "@agenticmind/shared/lib/profile"
import { knowledgeFeatureSettings } from "@agenticmind/shared/settings/knowledge-feature-settings"
import { mcpSettings } from "@agenticmind/shared/settings/mcp-settings"
import { createMcpHandler, withMcpAuth } from "mcp-handler"
import { timingSafeEqual } from "node:crypto"

import type { McpLimits } from "@/mcp-limits"

import {
  activeMcpLimits,
  MCP_MAX_DURATION_SECONDS,
  mcpServerLimitOptions,
  withRequestBodyLimit,
} from "@/mcp-limits"
import { getDb } from "@/server/lib/database"
import {
  getKnowledgeBlobStore,
  getKnowledgeGraphRepo,
  knowledgeFeatureFlags,
} from "@/server/lib/knowledge-deps"
import { verifyMcpToken } from "@/server/lib/mcp-jwt"

type ToolResult = {
  content: { type: "text"; text: string }[]
  isError?: boolean
}

const jsonContent = (value: unknown): ToolResult => {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  }
}

const errorContent = (message: string): ToolResult => {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  }
}

type ToolExtra = {
  authInfo?: { scopes?: string[]; clientId?: string; extra?: { tenantId?: string } }
}

// The active corpus-adaptive retrieval profile (Lever 3.2), resolved once at
// boot from RETRIEVAL_PARAMS. Unset / malformed ⇒ undefined ⇒ engine defaults.
const ACTIVE_RETRIEVAL_PARAMS = resolveRetrievalParams(knowledgeFeatureSettings.RETRIEVAL_PARAMS)
// The active answer policy (KNOWLEDGE_ANSWER_POLICY) with the profile's defaults,
// resolved on first use (after index.ts validated the profile and, in strict,
// refused a malformed policy). Unset ⇒ undefined ⇒ no enforcement; malformed in
// standard ⇒ undefined, as before.
let activeAnswerPolicy: { value: AnswerPolicy | undefined } | undefined
const answerPolicy = (): AnswerPolicy | undefined => {
  activeAnswerPolicy ??= {
    value: withProfileDefaults(
      parseAnswerPolicy(knowledgeFeatureSettings.KNOWLEDGE_ANSWER_POLICY),
      activeProfile(),
    ),
  }
  return activeAnswerPolicy.value
}

const toolDeps = (extra?: ToolExtra): McpToolDeps => {
  const flags = knowledgeFeatureFlags()
  return {
    tx: getDb(),
    cardsEnabled: flags.cardsEnabled,
    cacheEnabled: flags.cacheEnabled,
    graph: flags.graphragEnabled ? getKnowledgeGraphRepo() : undefined,
    scopes: extra?.authInfo?.scopes,
    actorUuid: extra?.authInfo?.clientId ?? null,
    blobStore: getKnowledgeBlobStore(),
    retrievalParams: ACTIVE_RETRIEVAL_PARAMS,
    faithfulnessTierB: flags.faithfulnessTierBEnabled,
    contestedSources: flags.contestedSourcesEnabled,
    evalHarvest: flags.evalHarvestEnabled,
    answerPolicy: answerPolicy(),
    acceptanceEvaluator: flags.acceptanceEvaluatorEnabled,
    piiRedaction: flags.piiRedactionEnabled,
    memoryPiiRedaction: knowledgeFeatureSettings.KNOWLEDGE_MEMORY_PII_REDACTION !== "off",
  }
}

/**
 * Runs a tool inside the caller's tenant context: opens a transaction with the
 * `app.current_tenant` GUC set from the verified token, so row-level security
 * scopes every query (and the answer cache) to that tenant. A credential without
 * a tenant is refused: there is no fallback to the default tenant, which would
 * silently widen a misconfigured caller into someone else's data.
 */
const runTenantScoped = async <T>(
  extra: ToolExtra,
  run: (deps: McpToolDeps) => Promise<T>,
): Promise<T> => {
  const tenantId = extra.authInfo?.extra?.tenantId
  if (tenantId === undefined || tenantId.trim() === "") {
    throw new Error("unauthorized: token has no tenant")
  }
  return withTenant(getDb(), tenantId, async (tx) => run({ ...toolDeps(extra), tx }))
}

/**
 * The hitl_* tools run only in the default tenant. hitl_requests has no
 * tenant_id yet (it is in the boot guard's GLOBAL_TABLES), so a request from any
 * other tenant would land where every tenant's hitl_respond could answer it.
 */
const runHitlScoped = async <T>(
  name: string,
  extra: ToolExtra,
  run: (deps: McpToolDeps) => Promise<T>,
): Promise<T> => {
  const tenantId = extra.authInfo?.extra?.tenantId?.trim() ?? ""
  if (tenantId !== "" && tenantId !== DEFAULT_TENANT_ID) {
    throw new Error(`${name}: human-in-the-loop is available only in the default tenant`)
  }
  return runTenantScoped(extra, run)
}

/**
 * Registers one knowledge tool. The two `as never` casts bridge a purely
 * type-level mismatch between the app's zod v4 and the SDK's own zod identity;
 * we `safeParse` inside so the handler always receives validated args.
 */
const registerKlTool = <S extends z.ZodType>(
  server: McpServer,
  name: string,
  title: string,
  description: string,
  schema: S,
  handle: (args: z.infer<S>, extra: ToolExtra) => Promise<ToolResult>,
): void => {
  server.registerTool(name, { title, description, inputSchema: schema as never }, (async (
    raw: unknown,
    extra: ToolExtra,
  ): Promise<ToolResult> => {
    const parsed = schema.safeParse(raw)
    if (!parsed.success) {
      return errorContent(`${name}: invalid arguments`)
    }
    const pending = pendingFieldsIn(name, parsed.data as Record<string, unknown>)
    if (pending.length > 0) {
      return errorContent(pendingFieldsMessage(name, pending))
    }
    return handle(parsed.data as z.infer<S>, extra)
  }) as never)
}

/** Builds the MCP handler; `limits` carries the per-call input element cap. */
const buildHandler = (limits: McpLimits) =>
  createMcpHandler(
    (server) => {
      registerKlTool(
        server,
        "kl_search",
        "Search knowledge base",
        "Search the knowledge base by semantic similarity. Returns the top-K passages with material titles and scores.",
        klSearchInput,
        async (args, extra) => {
          try {
            return jsonContent(await runTenantScoped(extra, async (d) => klSearch(d, args)))
          } catch (error) {
            return errorContent(error instanceof Error ? error.message : "kl_search failed")
          }
        },
      )

      registerKlTool(
        server,
        "kl_ask_global",
        "Ask the knowledge base",
        "Ask a natural-language question. Retrieves relevant passages, synthesises an answer, and returns citation markers keyed to source materials. The result carries a `status` you can gate on (supported | partial | unsupported | conflicted | needs_review | unverified; treat any status other than supported, including an unknown one, as not verified) plus the signals behind it (groundedness, unsupportedClaims, optional semanticGroundedness/contradictedClaims, contested). The answer is written in the language of the question. Optional intent/facts tailor the answer to the calling agent's goal.",
        klAskGlobalInput,
        async (args, extra) => {
          try {
            return jsonContent(await runTenantScoped(extra, async (d) => klAskGlobal(d, args)))
          } catch (error) {
            return errorContent(error instanceof Error ? error.message : "kl_ask_global failed")
          }
        },
      )

      registerKlTool(
        server,
        "kl_get_material",
        "Get material",
        "Fetch metadata for a single material by its UUID.",
        klGetMaterialInput,
        async (args, extra) => {
          try {
            return jsonContent(await runTenantScoped(extra, async (d) => klGetMaterial(d, args)))
          } catch (error) {
            return errorContent(error instanceof Error ? error.message : "kl_get_material failed")
          }
        },
      )

      registerKlTool(
        server,
        "kl_signal",
        "Emit feedback signal",
        "Emit a programmatic feedback signal (verified_supported, eval_passed, downstream_failure, …) on a prior answer by its askId. Drives the self-improving compounding loop without a human. Requires the knowledge:signal scope.",
        klSignalInput,
        async (args, extra) => {
          try {
            return jsonContent(await runTenantScoped(extra, async (d) => klSignal(d, args)))
          } catch (error) {
            return errorContent(error instanceof Error ? error.message : "kl_signal failed")
          }
        },
      )

      registerKlTool(
        server,
        "hitl_request",
        "Request human input",
        "Ask a human for a decision and suspend the loop on it (human-in-the-loop as a tool call). Returns immediately with { id, status: 'pending' } — it does NOT block for the answer; the durable request survives a long wait and a killed process. The human answers via hitl_respond and a worker resumes the paused consumer. Requires the hitl:request scope.",
        hitlRequestInput,
        async (args, extra) => {
          try {
            return jsonContent(
              await runHitlScoped("hitl_request", extra, async (d) => hitlRequest(d, args)),
            )
          } catch (error) {
            return errorContent(error instanceof Error ? error.message : "hitl_request failed")
          }
        },
      )

      registerKlTool(
        server,
        "hitl_respond",
        "Respond to a human-input request",
        "Deliver a human's answer to a pending hitl_request by id, marking it answered so the paused loop can resume. Requires the elevated hitl:respond scope (a human-facing token, not the requesting agent's own).",
        hitlRespondInput,
        async (args, extra) => {
          try {
            return jsonContent(
              await runHitlScoped("hitl_respond", extra, async (d) => hitlRespond(d, args)),
            )
          } catch (error) {
            return errorContent(error instanceof Error ? error.message : "hitl_respond failed")
          }
        },
      )

      registerKlTool(
        server,
        "hitl_get",
        "Poll a human-input request",
        "Poll your own pending hitl_request by id to read the human's answer and resume. Returns { id, status, response, expiresAt }; status is 'pending' until answered, then 'answered' (or 'expired'). Authorized to the requester only. Requires the hitl:request scope.",
        hitlGetInput,
        async (args, extra) => {
          try {
            return jsonContent(
              await runHitlScoped("hitl_get", extra, async (d) => hitlGet(d, args)),
            )
          } catch (error) {
            return errorContent(error instanceof Error ? error.message : "hitl_get failed")
          }
        },
      )

      registerKlTool(
        server,
        "mem_recall",
        "Recall memory",
        "Recall your beliefs (your private memory ∪ shared memory). Filter by subject or semantic query; pass asOf (ISO time) to time-travel to what was believed then.",
        memRecallInput,
        async (args, extra) => {
          try {
            return jsonContent(await runTenantScoped(extra, async (d) => memRecall(d, args)))
          } catch (error) {
            return errorContent(error instanceof Error ? error.message : "mem_recall failed")
          }
        },
      )

      registerKlTool(
        server,
        "mem_write",
        "Write memory",
        "Record a belief into your private memory (subject, predicate, object, confidence). Belief-revision-aware. Requires the memory:write scope.",
        memWriteInput,
        async (args, extra) => {
          try {
            return jsonContent(await runTenantScoped(extra, async (d) => memWrite(d, args)))
          } catch (error) {
            return errorContent(error instanceof Error ? error.message : "mem_write failed")
          }
        },
      )

      registerKlTool(
        server,
        "mem_forget",
        "Forget memory",
        "Retract one of your own beliefs by id. Soft + bitemporal: it drops from current memory but stays recallable via mem_recall `asOf`. The memory counterpart of kl_forget. Requires the elevated memory:admin scope.",
        memForgetInput,
        async (args, extra) => {
          try {
            return jsonContent(await runTenantScoped(extra, async (d) => memForget(d, args)))
          } catch (error) {
            return errorContent(error instanceof Error ? error.message : "mem_forget failed")
          }
        },
      )

      registerKlTool(
        server,
        "kl_ingest",
        "Ingest knowledge",
        "Add text to the knowledge base (chunked, embedded, distilled into fact cards, graph-extracted). Requires knowledge:write. Optional `lifecycle` (active | deprecated | superseded | archived) and `trustTier` tag the source's trust so retrieval prefers current, higher-trust material. Optional `idempotencyKey` makes retries safe: a repeat returns the first material with existed=true. `cards: false` skips fact cards for this call. Returns cardCount and existed. Later kl_ask_global / kl_search can cite it. Without `async` the call runs inline, as in 1.11, and answers with every card. `async: false` answers within the request's time cap and continues what does not fit (long card extraction) in a background job — the result carries `ingestionStatus` and `jobId`; poll kl_get_ingestion_status. `async: true` returns at once. Pass `source` (sourceType + externalId) to make it idempotent through the kl_upsert_source path. Without `source`, `occurredAt` (when the event happened) and `knowledgeType` (canonical | evidence | inference) let `period` and `mode` apply to the content.",
        klIngestInput,
        async (args, extra) => {
          try {
            return jsonContent(await runTenantScoped(extra, async (d) => klIngest(d, args)))
          } catch (error) {
            return errorContent(error instanceof Error ? error.message : "kl_ingest failed")
          }
        },
      )

      registerKlTool(
        server,
        "kl_material_by_key",
        "Material by idempotency key",
        "Look up the material a kl_ingest call stored under an idempotency key (your tenant only). Returns materialId (null when absent), status, lifecycle, chunkCount, cardCount and createdAt. Requires knowledge:read.",
        klMaterialByKeyInput,
        async (args, extra) => {
          try {
            return jsonContent(await runTenantScoped(extra, async (d) => klMaterialByKey(d, args)))
          } catch (error) {
            return errorContent(
              error instanceof Error ? error.message : "kl_material_by_key failed",
            )
          }
        },
      )

      registerKlTool(
        server,
        "kl_upsert_source",
        "Upsert a source",
        "Create or update a source by its external identity (sourceType + externalId within a connection) with a new revision — plain text or dialogue segments with speaker and timecodes. Idempotent: the same content answers 'unchanged', an older externalVersion 'stale'. An accepted revision is indexed in the background (poll kl_get_ingestion_status with the returned jobId) and becomes current once its passages are searchable. Only 'workspace' visibility is supported yet. Requires knowledge:write; the source's owner or knowledge:admin may update it.",
        klUpsertSourceInput,
        async (args, extra) => {
          try {
            return jsonContent(await runTenantScoped(extra, async (d) => klUpsertSource(d, args)))
          } catch (error) {
            return errorContent(error instanceof Error ? error.message : "kl_upsert_source failed")
          }
        },
      )

      registerKlTool(
        server,
        "kl_read_source",
        "Read a source",
        "Read the stored content of a source revision — the current one, or the exact revision an earlier citation names — whole or by segment range (dialogue) / character offset (text), capped by maxChars (default 20 000, at most 100 000) and paged with nextOffset. Returns the content hash so a quote can be checked against its revision, plus provenance and known limits. Not found and not permitted look the same. Requires knowledge:read.",
        klReadSourceInput,
        async (args, extra) => {
          try {
            return jsonContent(await runTenantScoped(extra, async (d) => klReadSource(d, args)))
          } catch (error) {
            return errorContent(error instanceof Error ? error.message : "kl_read_source failed")
          }
        },
      )

      registerKlTool(
        server,
        "kl_set_source_availability",
        "Set source availability",
        "Mark a source unavailable when its content disappeared at the provider (e.g. a file removed from a repository) without retracting it: it is kept but left out of search, answers, reads and counts until marked available again (or a changed revision becomes current). The source's owner with knowledge:write, or knowledge:admin; anything else answers not_found.",
        klSetSourceAvailabilityInput,
        async (args, extra) => {
          try {
            return jsonContent(
              await runTenantScoped(extra, async (d) => klSetSourceAvailability(d, args)),
            )
          } catch (error) {
            return errorContent(
              error instanceof Error ? error.message : "kl_set_source_availability failed",
            )
          }
        },
      )

      registerKlTool(
        server,
        "kl_get_ingestion_status",
        "Ingestion status",
        "Read a background indexing job by the jobId kl_ingest returned: status (queued, indexing, text_ready, ready, retry_wait, failed, superseded, retracted), attempts, card-extraction coverage and a safe error description. text_ready means the passages are searchable while cards are still being built. Another writer's job reads as not found. Requires knowledge:write.",
        klGetIngestionStatusInput,
        async (args, extra) => {
          try {
            return jsonContent(
              await runTenantScoped(extra, async (d) => klGetIngestionStatus(d, args)),
            )
          } catch (error) {
            return errorContent(
              error instanceof Error ? error.message : "kl_get_ingestion_status failed",
            )
          }
        },
      )

      registerKlTool(
        server,
        "kl_compile_skill",
        "Compile skill",
        "Compile a reusable, fully-cited SKILL.md for a target behaviour from the knowledge base: retrieve the corpus slice, extract imperative directives + negative examples (each cited), then fail-closed on a structural gate AND a decorrelated L2 faithfulness judge (a different model family than the extractor) before persisting a versioned skill. Requires knowledge:write. Needs a distinct CHAT_JUDGE_MODEL — an unset one fails closed rather than judging with the same mind.",
        klCompileSkillInput,
        async (args, extra) => {
          try {
            return jsonContent(await runTenantScoped(extra, async (d) => klCompileSkill(d, args)))
          } catch (error) {
            return errorContent(error instanceof Error ? error.message : "kl_compile_skill failed")
          }
        },
      )

      registerKlTool(
        server,
        "kl_forget",
        "Forget knowledge",
        "Permanently delete a material by its UUID and everything derived from it (chunks, cards, graph). The inverse of kl_ingest, for retraction / right-to-erasure. To retract a source, pass its source UUID as `id`, or `sourceType` (+ `connectionId`) with its external ID as `id`, and a `reason`: it leaves answers at once, its revisions and derived data are purged in the background, and a later delivery does not bring it back. Requires the knowledge:admin scope.",
        klForgetInput,
        async (args, extra) => {
          try {
            return jsonContent(await runTenantScoped(extra, async (d) => klForget(d, args)))
          } catch (error) {
            return errorContent(error instanceof Error ? error.message : "kl_forget failed")
          }
        },
      )

      // Layer-2 tool only when GraphRAG is enabled.
      if (knowledgeFeatureFlags().graphragEnabled && getKnowledgeGraphRepo() !== undefined) {
        registerKlTool(
          server,
          "kl_graph_neighbors",
          "Graph neighbors",
          "Find materials related to a given material via the knowledge graph (sharing an extracted entity).",
          klGraphNeighborsInput,
          async (args, extra) => {
            try {
              return jsonContent(
                await runTenantScoped(extra, async (d) => klGraphNeighbors(d, args)),
              )
            } catch (error) {
              return errorContent(
                error instanceof Error ? error.message : "kl_graph_neighbors failed",
              )
            }
          },
        )
      }
    },
    {
      serverInfo: { name: "agenticmind-knowledge", version: MCP_CONTRACT_VERSION },
      capabilities: { tools: {} },
      // mcp-handler passes these options through to `new McpServer(...)`.
      ...mcpServerLimitOptions(limits),
    },
    {
      // Mcp-handler mounts the streamable transport at `${basePath}/mcp`, so an
      // Empty basePath serves it at /mcp — the URL the README documents. (index.ts
      // Already routes /mcp here.)
      basePath: "",
      maxDuration: MCP_MAX_DURATION_SECONDS,
    },
  )

// Static-key principal (a fixed UUID so memory writes have a stable owner) and
// the scopes a static key grants: knowledge + memory read/write/admin and
// audit:write. Not knowledge:signal or the hitl:* scopes — mint a JWT for the
// feedback loop and human-in-the-loop. Documented in docs/security-model.md.
// Its tenant comes only from MCP_API_KEY_TENANT (read per request); without it
// every tool call is refused.
const API_KEY_PRINCIPAL = "00000000-0000-0000-0000-000000000001"

if (
  mcpSettings.MCP_API_KEY !== undefined &&
  mcpSettings.MCP_API_KEY !== "" &&
  (mcpSettings.MCP_API_KEY_TENANT === undefined || mcpSettings.MCP_API_KEY_TENANT === "")
) {
  console.warn(
    "[MCP] MCP_API_KEY is set without MCP_API_KEY_TENANT: static-key tool calls will be refused (token has no tenant)",
  )
}
const API_KEY_SCOPES = [
  "knowledge:read",
  "knowledge:write",
  "knowledge:admin",
  "memory:read",
  "memory:write",
  "memory:admin",
  AUDIT_WRITE_SCOPE,
]

/** Constant-time string compare (avoid leaking the key through timing). */
const constantTimeEqual = (a: string, b: string): boolean => {
  const ab = Buffer.from(a, "utf8")
  const bb = Buffer.from(b, "utf8")
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

/**
 * Fail-closed bearer verification. Two accepted forms:
 *   1) the static `MCP_API_KEY` (simple single-tenant — no mint, no DB row), or
 *   2) a per-token typ="mcp" JWT whose jti is active (least-privilege, revocable).
 */
export const verifyMcpAccess = async (
  _req: Request,
  bearer?: string,
): Promise<AuthInfo | undefined> => {
  if (bearer === undefined || bearer === "") {
    return undefined
  }
  const apiKey = mcpSettings.MCP_API_KEY
  if (apiKey !== undefined && apiKey.length > 0 && constantTimeEqual(bearer, apiKey)) {
    return {
      token: bearer,
      scopes: API_KEY_SCOPES,
      clientId: API_KEY_PRINCIPAL,
      extra: {
        userUuid: API_KEY_PRINCIPAL,
        actorType: "service",
        tenantId: mcpSettings.MCP_API_KEY_TENANT,
      },
    }
  }
  const verified = await verifyMcpToken(bearer)
  if (verified === null) {
    return undefined
  }
  const check = await checkMcpToken({ tx: getDb(), jti: verified.jti }).unwrapOr({
    active: false as const,
    reason: "unknown" as const,
  })
  if (!check.active) {
    return undefined
  }
  const scopes = check.scopes.length > 0 ? check.scopes : ["knowledge:read"]
  return {
    token: bearer,
    scopes,
    clientId: verified.userUuid,
    extra: {
      userUuid: verified.userUuid,
      jti: verified.jti,
      actorType: check.actorType,
      tenantId: check.tenantId,
    },
  }
}

let cachedMcpFetch: ((req: Request) => Promise<Response>) | undefined

/**
 * The MCP fetch handler: the request body is size-capped first, then the bearer
 * is verified (knowledge:read at the endpoint). Built on first use, after
 * index.ts has validated the profile and the limits at boot.
 */
export const mcpFetch = async (req: Request): Promise<Response> => {
  if (cachedMcpFetch === undefined) {
    const limits = activeMcpLimits()
    cachedMcpFetch = withRequestBodyLimit(
      withMcpAuth(buildHandler(limits), verifyMcpAccess, {
        required: true,
        requiredScopes: ["knowledge:read"],
      }),
      limits.maxRequestBodyBytes,
    )
  }
  return cachedMcpFetch(req)
}
