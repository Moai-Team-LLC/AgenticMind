/**
 * Retraction and availability of sources (contract 1.12.0).
 *
 * Retraction (kl_forget by source): the tombstone is set and the source's
 * revisions and everything derived from them are erased in the same
 * transaction, under the source's row lock. Erasure therefore does not depend
 * on a worker serving the tenant, and no revision can slip past it: a delivery
 * that committed before the lock is erased with the rest, one that waits for
 * the lock sees the tombstone. The tombstoned row stays, with its descriptive
 * fields scrubbed, so a later delivery of the same identity answers
 * `retracted` instead of bringing the source back — only an admin's
 * `allowResurrect` does, as a new revision.
 *
 * Availability: a source whose content left the provider is kept but not
 * answered until marked available again or a new revision becomes current.
 * Every change is recorded in `source_events` with the caller's reason and
 * moves the corpus revision.
 */

import type { Transaction } from "@agenticmind/shared/database/client"
import type { SourceIdentity } from "@agenticmind/shared/database/query/knowledge/sources"
import type { Result } from "neverthrow"

import {
  bumpCorpusRevision,
  lockSourceById,
  lockSourceByIdentity,
  purgeRetractedSource,
  recordSourceEvent,
  scrubRetractedSource,
  setAvailability,
  setTombstone,
} from "@agenticmind/shared/database/query/knowledge/sources"
import { hasScope } from "@agenticmind/shared/lib/knowledge/mcp-scopes"

const unwrap = <T>(res: Result<T, { message: string }>): T => {
  if (res.isErr()) {
    throw new Error(res.error.message)
  }
  return res.value
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

export type LifecycleDeps = {
  tx: Transaction
  actorUuid: string | null
  scopes?: readonly string[]
}

export type RetractResult =
  | { found: false }
  | { found: true; sourceId: string; tombstonedAt: string }

/**
 * Retracts the source named by `identity`, or by `sourceId`. Idempotent: a
 * retracted source answers its existing tombstone. `found: false` when no
 * such source exists in the tenant.
 */
export const retractSource = async (
  deps: LifecycleDeps,
  target: { identity: SourceIdentity } | { sourceId: string },
  reason: string | null,
): Promise<RetractResult> => {
  const { tx } = deps
  let source = null
  if ("identity" in target) {
    source = unwrap(await lockSourceByIdentity({ tx, identity: target.identity }))
  } else if (UUID.test(target.sourceId)) {
    source = unwrap(await lockSourceById({ tx, id: target.sourceId }))
  }
  if (source === null) {
    return { found: false }
  }
  if (source.tombstonedAt !== null) {
    return {
      found: true,
      sourceId: source.id,
      tombstonedAt: source.tombstonedAt.toISOString(),
    }
  }
  const tombstonedAt = unwrap(await setTombstone({ tx, id: source.id, tombstoned: true, reason }))
  if (tombstonedAt === null) {
    throw new Error("retract: tombstone not set")
  }
  unwrap(
    await recordSourceEvent({
      tx,
      sourceId: source.id,
      kind: "retracted",
      actor: deps.actorUuid,
      reason,
    }),
  )
  // Erase now, still under the lock: every revision of the source, whatever its
  // acceptance time, with its passages, cards, graph mentions, jobs and cached answers.
  const purged = unwrap(await purgeRetractedSource({ tx, sourceId: source.id }))
  unwrap(await scrubRetractedSource({ tx, id: source.id }))
  unwrap(
    await recordSourceEvent({
      tx,
      sourceId: source.id,
      kind: "purged",
      actor: deps.actorUuid,
      reason: `${purged.materials} revision material(s) removed`,
    }),
  )
  unwrap(await bumpCorpusRevision({ tx }))
  return { found: true, sourceId: source.id, tombstonedAt: tombstonedAt.toISOString() }
}

/** Clears a tombstone for an admin's `allowResurrect`, recorded with the actor. */
export const resurrectSource = async (deps: LifecycleDeps, sourceId: string): Promise<void> => {
  if (!hasScope(deps.scopes, "knowledge:admin")) {
    throw new Error("allowResurrect needs the knowledge:admin scope")
  }
  unwrap(await setTombstone({ tx: deps.tx, id: sourceId, tombstoned: false }))
  unwrap(
    await recordSourceEvent({
      tx: deps.tx,
      sourceId,
      kind: "resurrected",
      actor: deps.actorUuid,
      reason: "allowResurrect",
    }),
  )
}

/**
 * Marks a source unavailable (kept, not answered) or available again.
 * `not_found` for an unknown or retracted source and for a caller that is
 * neither its owner nor knowledge:admin — the three are indistinguishable.
 */
export const setSourceAvailability = async (
  deps: LifecycleDeps,
  identity: SourceIdentity,
  available: boolean,
  reason: string,
): Promise<{ outcome: "updated" | "unchanged" | "not_found" }> => {
  const { tx } = deps
  const source = unwrap(await lockSourceByIdentity({ tx, identity }))
  const admin = hasScope(deps.scopes, "knowledge:admin")
  const permitted =
    source !== null && (admin || (source.owner !== null && source.owner === deps.actorUuid))
  if (source === null || source.tombstonedAt !== null || !permitted) {
    return { outcome: "not_found" }
  }
  if (source.available === available) {
    return { outcome: "unchanged" }
  }
  unwrap(await setAvailability({ tx, id: source.id, available, reason }))
  unwrap(
    await recordSourceEvent({
      tx,
      sourceId: source.id,
      kind: available ? "available" : "unavailable",
      actor: deps.actorUuid,
      reason,
    }),
  )
  unwrap(await bumpCorpusRevision({ tx }))
  return { outcome: "updated" }
}
