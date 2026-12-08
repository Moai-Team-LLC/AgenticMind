/**
 * Carries a gateway guard flag on a document (AgenticGateway ADR-0005) into the
 * engine's own audit trail. The header contract lives in ./document-input.
 */

import type { Transaction } from "@agenticmind/shared/database/client"

import { recordGuardEvent } from "@agenticmind/shared/database/query/knowledge/guard-events"
import { createHash } from "node:crypto"

/**
 * The flags one model step returned for a document. Card extraction runs
 * outside any transaction (background jobs), so the flags travel with its
 * result until the transaction that stores the cards records them.
 */
export type DocumentGuardFlagSet = { tool: string; flags: readonly string[] }

/**
 * Records that the gateway flagged a document it let through: one `guard_events`
 * row per flag (reason `<flag>_flagged`, the document's sha256 — never its text)
 * and one worker log line naming the material. Runs in a savepoint so a failed
 * audit insert cannot abort the caller's transaction; a failure is logged, not
 * thrown — the cards were already extracted and the log line still names them.
 */
export const recordDocumentGuardFlags = async (props: {
  tx: Transaction
  materialId: string
  tool: string
  body: string
  flags: readonly string[]
}): Promise<void> => {
  if (props.flags.length === 0) {
    return
  }
  console.warn(
    `index: gateway guard flagged ${props.flags.join(",")} in material ${props.materialId} (${props.tool}); extracted as document input`,
  )
  const inputHash = createHash("sha256").update(props.body).digest("hex")
  try {
    await props.tx.transaction(async (sp) => {
      for (const flag of props.flags) {
        const res = await recordGuardEvent({
          tx: sp,
          event: { actorUuid: null, tool: props.tool, reason: `${flag}_flagged`, inputHash },
        })
        if (res.isErr()) {
          throw new Error(res.error.message)
        }
      }
    })
  } catch (error) {
    console.warn(
      `index: guard event not recorded for material ${props.materialId}: ${String(error)}`,
    )
  }
}

/** Records every set (see recordDocumentGuardFlags); a set without flags writes nothing. */
export const recordDocumentGuardFlagSets = async (props: {
  tx: Transaction
  materialId: string
  body: string
  sets: readonly DocumentGuardFlagSet[]
}): Promise<void> => {
  for (const set of props.sets) {
    await recordDocumentGuardFlags({
      tx: props.tx,
      materialId: props.materialId,
      tool: set.tool,
      body: props.body,
      flags: set.flags,
    })
  }
}
