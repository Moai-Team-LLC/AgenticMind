# AgenticMind MCP Tool Contract

The stable, versioned surface that agents and products build on. The contract is
the set of MCP **tool names**, their **input schemas**, and the **scopes** they
require. It is surfaced to clients as `serverInfo.version` and guarded in CI by a
snapshot test (`packages/shared/src/lib/knowledge/mcp-contract.test.ts`).

**Current version: `1.11.0`** (see `MCP_CONTRACT_VERSION` in
`packages/shared/src/lib/knowledge/mcp-tools.ts`).

## Tools

| Tool | Scope | Required input | Optional input |
| --- | --- | --- | --- |
| `kl_search` | `knowledge:read` | `q` | `queries`, `limit`, `tokenBudget` |
| `kl_ask_global` | `knowledge:read` | `question` | `intent`, `facts` |
| `kl_get_material` | `knowledge:read` | `id` | — |
| `kl_graph_neighbors` | `knowledge:read` | `materialId` | `limit` |
| `kl_ingest` | `knowledge:write` | `title`, `text` | `language`, `lifecycle`, `trustTier`, `idempotencyKey`, `cards` |
| `kl_material_by_key` | `knowledge:read` | `key` | — |
| `kl_compile_skill` | `knowledge:write` | `target` | `name`, `query`, `limit`, `version` |
| `kl_forget` | `knowledge:admin` | `id` | — |
| `kl_signal` | `knowledge:signal` | `askId`, `signal` | `strength`, `note` |
| `mem_recall` | `memory:read` | — | `subject`, `query`, `asOf`, `includeShared`, `limit` |
| `mem_write` | `memory:write` | `subject`, `predicate`, `object` | `confidence`, `embed` |
| `mem_forget` | `memory:admin` | `id` | — |
| `hitl_request` | `hitl:request` | `question` | `kind`, `requestId`, `context`, `expiresInSeconds` |
| `hitl_respond` | `hitl:respond` | `id`, `answer` | — |
| `hitl_get` | `hitl:request` | `id` | — |

`kl_graph_neighbors` is exposed only when GraphRAG is enabled
(`KNOWLEDGE_GRAPHRAG_ENABLED=true`). All write/signal tools assert their scope in
code (fail-closed); `kl_forget` requires the elevated `knowledge:admin` (strictly
above `knowledge:write`) and `mem_forget` the elevated `memory:admin` (above
`memory:write`); read tools require `knowledge:read` at the endpoint. `hitl_respond`
needs `hitl:respond`, a human-facing scope the requesting agent's own token should not
carry. The non-MCP `POST /hooks/audit` endpoint requires `audit:write`.

Every input collection is bounded (array `maxItems`, map `maxProperties`), and the
request body and per-call element count can be capped — see
[configuration knobs](docs/knobs.md#mcp-input-limits).

Every tool runs inside the caller's tenant: the tenant comes from the verified
token (`mcp_tokens.tenant_id`), or for the static `MCP_API_KEY` from
`MCP_API_KEY_TENANT`. A credential without a tenant is refused with
`unauthorized: token has no tenant`; there is no fallback to the default tenant.
The `hitl_*` tools run only in the default tenant: `hitl_requests` has no
`tenant_id` yet, so a call from any other tenant is refused with
`<tool>: human-in-the-loop is available only in the default tenant`.

`kl_ingest` with `idempotencyKey` (1–200 characters of `A-Za-z0-9:._#-`) is
idempotent per tenant: a repeated key returns the material stored under it with
`existed: true` instead of ingesting again, also when the calls race. `cards`
can only switch fact-card extraction off for that call; the server flag decides
whether cards are on at all. The result carries `existed` and `cardCount`.
`kl_material_by_key` returns `materialId` (null when absent), `status`,
`lifecycle`, `chunkCount`, `cardCount` and `createdAt` for a key.

### Changes

- **1.11.0** — `kl_ingest` gains optional `idempotencyKey` and `cards`; new
  read tool `kl_material_by_key`. Additive.
- **1.10.0** — the three `hitl_*` tools (`hitl_request`, `hitl_respond`,
  `hitl_get`). Additive.

## Versioning policy (SemVer)

The contract version is independent of the package/release version.

- **PATCH** (`x.y.Z`) — wording-only changes to a tool description; no shape change.
- **MINOR** (`x.Y.0`) — **additive, backward-compatible**: a new tool, or a new
  **optional** input field. Existing clients keep working.
- **MAJOR** (`X.0.0`) — **breaking**: a tool removed or renamed, an input field
  removed or renamed, or a field becoming **required**. Requires a deprecation
  notice (see below).

Any change to the tool set or an input schema must bump `MCP_CONTRACT_VERSION` in
the same PR and update the snapshot test — otherwise the contract test fails. This
makes every contract change deliberate and reviewed.

## Deprecation

Breaking a tool or field follows a two-step path:

1. Mark it deprecated in the tool description and in this file, ship the
   replacement alongside it (MINOR bump).
2. Remove it no earlier than the next MAJOR, after a deprecation window.

Never remove or repurpose a tool/field silently within a MAJOR line.

## Stability guarantee

Within a MAJOR line, a product that pins `serverInfo.version` to `1.x` can rely on:

- every tool listed above remaining present with the same name and scope,
- every required input staying required and every optional input staying optional,
- no input field changing type.

New optional fields and new tools may appear (MINOR) — clients should ignore
unknown fields and tools they don't use.

## Answer envelope (output)

The contract above freezes tool **inputs** (names, fields, required, scopes). Tool
**outputs** are additive-only and not version-gated: new fields may be added to a
result envelope at any time, and clients must ignore unknown ones. For example,
`kl_ask_global` answers carry a `status` to gate on — `supported`, `partial`,
`unsupported`, `conflicted` or `needs_review` — and the Tier-A faithfulness signals
behind it — `groundedness` (0..1 fraction of claim-sentences with a resolving
citation), `unsupportedClaims`, and `abstained` — alongside `citations`; and `mem_recall` annotates beliefs with
`contested` + `effectiveConfidence`. These are advisory: an agent may gate on them,
but their presence never breaks a client that ignores them.

## MCP registry

AgenticMind is self-hosted, so no registry manifest is published (the former
`server.json` was dropped). Clients discover the tool set from the server itself
(`tools/list`) and pin the contract through `serverInfo.version`.
