# AgenticMind MCP Tool Contract

The stable, versioned surface that agents and products build on. The contract is
the set of MCP **tool names**, their **input schemas**, and the **scopes** they
require. It is surfaced to clients as `serverInfo.version` and guarded in CI by a
snapshot test (`packages/shared/src/lib/knowledge/mcp-contract.test.ts`).

**Current version: `1.13.0`** (see `MCP_CONTRACT_VERSION` in
`packages/shared/src/lib/knowledge/mcp-tools.ts`).

## Tools

| Tool | Scope | Required input | Optional input |
| --- | --- | --- | --- |
| `kl_search` | `knowledge:read` | `q` | `queries`, `limit`, `tokenBudget`, `mode`, `sourceTypes`, `period` |
| `kl_ask_global` | `knowledge:read` | `question` | `intent`, `facts`, `mode`, `sourceTypes`, `period` |
| `kl_get_material` | `knowledge:read` | `id` | — |
| `kl_graph_neighbors` | `knowledge:read` | `materialId` | `limit` |
| `kl_signal` | `knowledge:signal` | `askId`, `signal` | `strength`, `note` |
| `kl_ingest` | `knowledge:write` | `title`, `text` | `language`, `lifecycle`, `trustTier`, `idempotencyKey`, `cards`, `source`, `async`, `occurredAt`, `knowledgeType` |
| `kl_material_by_key` | `knowledge:read` | `key` | — |
| `kl_compile_skill` | `knowledge:write` | `target` | `name`, `query`, `limit`, `version` |
| `kl_forget` | `knowledge:admin` | `id` | `sourceType`, `connectionId`, `reason` |
| `kl_upsert_source` | `knowledge:write` | `source`, `revision` | `expectedRevisionId`, `allowResurrect` |
| `kl_get_ingestion_status` | `knowledge:write` | `jobId` | — |
| `kl_read_source` | `knowledge:read` | `sourceId` | `revisionId`, `range`, `offset`, `maxChars` |
| `kl_set_source_availability` | `knowledge:write` | `sourceType`, `externalId`, `available`, `reason` | `connectionId` |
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

- **1.13.0** — `kl_ingest` results gain `occurredAtFilled` (a repeated
  `idempotencyKey` with `occurredAt` dates a material stored without a date);
  `kl_ask_global` answers can carry the status `unverified` (below) and are
  written in the language of the question; a period named in the words of a
  `kl_search` query or a `kl_ask_global` question puts the material dated inside
  it first (answers carry `inferredPeriod`). No input changes: a 1.12 call parses
  to exactly what it sent.
- **1.12.0** — sources and revisions (below): new tools `kl_upsert_source`,
  `kl_get_ingestion_status`, `kl_read_source`, `kl_set_source_availability`;
  `kl_search` / `kl_ask_global` gain `mode`, `sourceTypes`, `period`; `kl_ingest`
  gains `source` and `async`; `kl_forget` gains `sourceType`, `connectionId`,
  `reason`. Additive: a 1.11 call parses to exactly what it sent.
- **1.11.0** — `kl_ingest` gains optional `idempotencyKey` and `cards`; new
  read tool `kl_material_by_key`. Additive.
- **1.10.0** — the three `hitl_*` tools (`hitl_request`, `hitl_respond`,
  `hitl_get`). Additive.

## Sources and revisions (1.12.0)

Contract 1.12.0 adds sources: a thing at a provider — a meeting, a document, a
chat thread, a file in a repository — that is delivered again and again and
changes over time. Every 1.12.0 field is optional and has no default, so a call
written for 1.11 behaves exactly as before. The full shapes, including outputs,
are frozen in `packages/shared/src/lib/knowledge/source-contract.ts` and its JSON
Schema snapshot (`__contract__/source-tools.schema.json`).

> **Served in full.** Every tool and field of 1.12.0 is implemented; the
> pending list (`contract-pending.ts`) is empty, and `contract-pending.test.ts`
> keeps it so for the 0.15.0 release. The answer cache does not key on `mode`,
> `sourceTypes` or `period` yet, so a call that sets any of them neither reads
> nor writes it.

### Identity and revisions

- A source is identified within the tenant by `connectionId` (the integration
  instance; omitted = `default`) + `sourceType` (lower-case, e.g. `meeting`,
  `repo_file`) + `externalId` (the provider's id). Equal content under two
  identities stays two sources: authorship and access are never merged by hash.
- Each changed delivery becomes a **revision**. The server computes `contentHash`
  (sha256 of the normalized content); the caller does not supply it.
- A source has at most one **current** revision. A new revision becomes current
  only once its passages are searchable (`text_ready`); until then the previous
  one keeps answering. Each switch increments the tenant's corpus revision,
  reported by `kl_ask_global` as `corpusRevision`.
- The principal that creates a source owns it. Another writer may not update or
  hide it; `knowledge:admin` may.
- Materials ingested without a source stay as they are: no source is assigned to
  them after the fact, and they are always current. They count as `canonical`
  and are dated by their ingest unless `kl_ingest` gave them a `knowledgeType`
  or an `occurredAt` (below).

### `kl_upsert_source`

`source` carries the identity plus `title`, `sourceUrl`, `knowledgeType`
(default `canonical`), `language`, `visibility` and `recipients`. `revision`
carries exactly one of `text` (≤ 200 000 characters) or `segments` (≤ 5 000
utterances `{speaker, speakerId, text, startMs, endMs}`, ≤ 200 000 characters in
total; the array order is the segment index), plus `externalVersion` (the
provider's ordering), `occurredAt` (when the event happened), `provenance`
(`repo`, `path`, `commitSha`, `ref`, `environment`) and `warnings` (known limits
of this content, e.g. "no timecodes", shown wherever it is cited).

The call answers one `outcome`, checked in this order:

| `outcome` | When | Fields |
| --- | --- | --- |
| `retracted` | the source was retracted; nothing is stored (unless `allowResurrect`, which needs `knowledge:admin`) | `sourceId` |
| `conflict` | `expectedRevisionId` is set and is not the current revision (`null` expects no current revision) | `sourceId`, `currentRevisionId` |
| `unchanged` | the content hash equals the current revision, or a revision still being indexed | `sourceId`, `revisionId`, `jobId` (null when indexed), `contentHash` |
| `stale` | `externalVersion` is older than one already received | `sourceId`, `currentRevisionId` |
| `accepted` | a new revision was stored and queued for indexing | `sourceId`, `revisionId`, `jobId`, `contentHash`, `created` |

The current pointer only moves forward: a job whose revision is older than the
source's current revision when its passages are ready does not take it over; it
ends `superseded` (indexed and kept for history, no cards built).

**Visibility.** `workspace` (everyone in the tenant) is the only value accepted
until per-document access control ships; `restricted` (owner, listed principals
and `group:<name>` groups) and `personal` (owner and listed principals only;
groups grant nothing, admins have no implicit access) are reserved and refused
with an explicit error until then. Visibility is fixed when a source is created:
a later upsert with a different value is refused. Changing it is a separate
operation, not part of this contract.

### Background indexing — `kl_get_ingestion_status`

`kl_upsert_source`, and `kl_ingest` with `source` or `async: true`, return a
`jobId` at once; indexing runs in a durable job outside the request.
`kl_get_ingestion_status({ jobId })` answers `{ found: false }` for an unknown job
or another writer's job (unless the caller has `knowledge:admin`), otherwise:

| `status` | Meaning |
| --- | --- |
| `queued` | stored, waiting for a worker |
| `indexing` | passages and embeddings in progress |
| `text_ready` | passages are searchable; cards are still being built (with `error` set, a card step failed and will be retried) |
| `ready` | done |
| `retry_wait` | a retryable failure before the passages exist; another attempt is scheduled |
| `failed` | attempts exhausted or a permanent error; `error` says why |
| `superseded` | finished after a newer revision of the source was accepted |
| `retracted` | the source was retracted while the job ran |

`coverage` reports card extraction over the whole text (`processedChars`,
`totalChars`, `windows`, `failedWindows`); `error` is `{ code, message }` with a
safe message, never a stack trace. A job can end `ready` with an `error` of code
`cards_partial` when some windows of the text could not be read after the model
call's own retries: the cards of the others are kept at once and `coverage` says
what is missing. The card step is retried only when no window could be read.
A synchronous ingest keeps the readable windows' cards the same way. A job is
retried with exponential backoff and
jitter up to 5 attempts; a job that fails after `text_ready` keeps its passages
searchable. A repeated `async` delivery of the same ingest (same title, text,
language and trust fields) answers the existing job, and re-queues it if it had
failed. Jobs are run by the worker process (`apps/worker`); a deployment without
it keeps `async` ingests queued.

### `kl_read_source`

Reads the stored content of the current revision, or of `revisionId` (e.g. the
one an old citation names) while it is still stored. A dialogue revision is read
by `range` (`fromSegment`..`toSegment`, inclusive), a text revision by `offset`;
both are capped by `maxChars` (default 20 000, at most 100 000) and page with
`nextOffset` / `truncated` — the next character offset for text, the next
segment index for a dialogue (at least one segment is always returned). The result carries `contentHash`, so a quote can be
checked against the revision it came from. An unknown, retracted, unavailable or
not permitted source all answer `{ found: false }`.

### Retraction — `kl_forget`

`kl_forget({ id })` with a material UUID deletes that material as before. To
retract a source, pass its source UUID as `id`, or pass `sourceType` (+
`connectionId`) with the external ID as `id`; `reason` goes to the audit trail. A
retracted source leaves search, answers, reads and counts at once, and its
revisions, passages, cards, graph mentions and cached answers are erased in the
same call — erasure does not wait for, or depend on, a background worker
(`purgeJobId` is reserved and not set). Delivering the same source again answers
`retracted` and does not bring it back; an admin's `allowResurrect` stores the
delivery as a new revision. A material that belongs to a source revision is not
forgotten on its own: retract the source.

### `kl_set_source_availability`

For content that disappeared at the provider (a file removed from a repository)
but must not be erased: `available: false` keeps the source and leaves it out of
search (every mode), answers, reads and counts; `available: true` brings it back,
and so does an upsert that stores a new revision (an `unchanged` upsert does not).
Repeating the current state answers `unchanged`. The source's owner with
`knowledge:write`, or `knowledge:admin`, may call it; any other caller, an unknown
source and a retracted one all answer `not_found`.

### Retrieval modes and knowledge types

Every source has a `knowledgeType`: `canonical` (authoritative — approved
decisions, maintained documentation), `evidence` (a record of what was said or
observed; saying it does not make it true) or `inference` (produced by a model).
Cards extracted from a source are typed too: a verbatim quote from evidence is
`evidence`, a model's restatement is `inference`.

| `mode` | Revisions | Knowledge types | Lifecycle |
| --- | --- | --- | --- |
| omitted | current | all, as before 1.12 | as before (stale sources down-weighted) |
| `current` | current | `canonical` only | `active` only |
| `research` | current | all, each labelled | all, labelled |
| `history` | current and superseded (`isCurrent`) | all, each labelled | all, labelled |

`sourceTypes` keeps only sources of those types (materials without a source never
match). `period` (`from`, `to`) filters on a revision's `occurredAt` (for a
material without a source, the one its `kl_ingest` gave), falling back to when
it was captured. The filters apply to passages and cards alike, before
ranking. Graph relations record no material they came from, so a scoped
`kl_ask_global` is answered without graph context; an unscoped one keeps it,
offering only paths whose every entity a retrievable material mentions (a
source's current revision, never a retracted or unavailable source). Search
hits and citations gain the source fields
`sourceId`, `revisionId`, `sourceType`, `isCurrent`, `knowledgeType`,
`occurredAt`, `sourceUrl`, `segmentRange`, `speaker`, `startMs`, `endMs`,
`provenance` and `warnings` (null for a material without a source).

A period named in the words of a `kl_search` query or a `kl_ask_global`
question (1.13.0) — a date or a day range with a month name ("13–15 ноября",
"10 серпня", "November 13"), an ISO or dotted date, a month after a preposition
("в ноябре", "у листопаді", "in November"), today, yesterday, this or last week
or month, in Russian, Ukrainian or English — is a preference, not a filter,
when the call passes no `period` of its own: the hits and sources dated inside
it (by the rule above) are retrieved on their own and put first, and the rest
follow. A date without a year is its latest occurrence not after the call. The
answer then carries `inferredPeriod` (`from`, `to`, whole UTC days), the prompt
tells the model which period was asked about, and the answer cache is neither
read nor written (it cannot tell one day from the next).

### `kl_ingest` with `source` or `async`

`source` (`sourceType`, `externalId`, `connectionId`, `sourceUrl`,
`knowledgeType`) makes an ingest idempotent: it runs the `kl_upsert_source` path
with the text as a revision and answers that envelope plus `materialId`.
`source` and `idempotencyKey` are two idempotency mechanisms and cannot be
combined: a call that sets both is refused. `cards: false` switches card
extraction off on the `source` path too.
Without `source`, `occurredAt` (when the recorded event happened, e.g. the
meeting) and `knowledgeType` (default `canonical`) describe the material:
`period` and `mode` treat it as they treat a source revision, and its hits and
citations carry both. A repeated `idempotencyKey` fills either one the material
does not have yet and never rewrites one, so a corpus delivered before 1.12 can
be dated by delivering it again. Such a repeat re-indexes nothing (no passage,
embedding, card or job is added) and, when it carries `occurredAt`, its result
reports `occurredAtFilled`: `true` when the date was stored by this call, `false`
when the material already had one (kept as it was). The key is looked up in the
caller's tenant only. With `source` both are refused: the source and its
revisions carry them.
`async: true` returns at once with `materialId`, `jobId` and
`ingestionStatus: "queued"`. Without `source`, the result keeps the 1.11 fields —
`status` is still the **material's** status (`embedded` once its passages are
stored), plus `chunkCount`, `cardCount` and `existed` — and gains
`ingestionStatus` (the background job's status, `ready` when nothing is left)
and `jobId`. Without `async` the call runs inline exactly as in 1.11: it answers
once every step is done, so `cardCount` is final and `ingestionStatus` is
`ready`. `async: false` answers within the request's time cap instead: a step
that would run past it (typically card extraction of a long text) is handed to a
background job and the result says `ingestionStatus: "text_ready"` (or `queued`)
with that `jobId` — never an empty response; `cardCount` then counts the cards
stored so far. A
repeated `async` delivery of the same ingest answers its existing job with
`existed: true`; an `idempotencyKey` whose material is still being indexed
reports that job.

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
`unsupported`, `conflicted`, `needs_review` or `unverified` — and the Tier-A faithfulness signals
behind it — `groundedness` (0..1 fraction of claim-sentences with a resolving
citation), `unsupportedClaims`, and `abstained` — alongside `citations`; and `mem_recall` annotates beliefs with
`contested` + `effectiveConfidence`. These are advisory: an agent may gate on them,
but their presence never breaks a client that ignores them. Only `supported`
means the answer was checked: a client must treat any other `status` — including
a value it does not know, since new ones arrive in MINOR versions — as not
verified, never as `supported`.

`unverified` (1.13.0): every claim of the answer is cited, but the semantic
faithfulness judge this deployment configured (Tier B) gave no verdict — the
call failed, timed out, returned an unreadable reply, or judged no claim. Such
an answer is never served from or written to the answer cache. The judge and
the contested-sources check share one limit: at most 8 s, and never past the
request deadline (20 s after the ask starts, minus 1.5 s for the response). A
client should allow `kl_ask_global` at least 25 s; within that a hung judge
yields an `unverified` answer, not a timeout. A deployment
without the judge never returns `unverified`; its fully cited answers stay
`supported`. A deployment whose answer policy requires semantic verification
keeps marking these answers `needs_review` (or refusing them) as before.

The answer is written in the language of the question. A question with at
least one Cyrillic word of two or more letters is a Cyrillic question, however
many Latin product names or acronyms it carries (unless every Cyrillic word is a
capitalised name inside a Latin sentence: "What did Алекс decide?"). Outside
quoted text, a Cyrillic question is answered in Russian when it has a letter only
Russian has (ы, э, ё, ъ) or a common word only Russian has (что, какой, кто …),
and in Ukrainian when it has a letter only Ukrainian has (і, ї, є, ґ), an
apostrophe inside a word, or a common word only Ukrainian has (що, який, хто …);
without such a sign, and for any other question, the model answers in the
question's own language. A cached answer is served only to a question of the
same script and the same detected language: an answer cached for a Latin
question is never served to a Cyrillic one.

## MCP registry

AgenticMind is self-hosted, so no registry manifest is published (the former
`server.json` was dropped). Clients discover the tool set from the server itself
(`tools/list`) and pin the contract through `serverInfo.version`.
