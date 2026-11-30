/**
 * Which tenants the background sweeps may touch.
 *
 * WORKER_TENANTS is an explicit allow-list (comma-separated UUIDs). Unset means
 * only the default tenant, so a single-tenant install behaves as before. An
 * empty or unparsable value refuses the start instead of guessing: a typo must
 * not silently widen (or silently empty) the set of tenants the worker reads.
 *
 * The tenants actually swept on a run are the allow-list intersected with the
 * tenants that hold an active MCP token. The default tenant, when allowed, is
 * always swept: a single-tenant install may run on a static key alone and have
 * no token rows at all.
 *
 * This module imports nothing through the app alias, so its tests also run
 * under the plain vitest job.
 */

import type { Transaction } from "@agenticmind/shared/database/client"

import { withTenant } from "@agenticmind/shared/database/client"
import { DEFAULT_TENANT_ID } from "@agenticmind/shared/database/schema/knowledge/_tenant"
import { sql } from "drizzle-orm"

/** The pool-level database handle that withTenant opens transactions on. */
export type Database = Parameters<typeof withTenant>[0]

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

export type ParsedTenants = { ok: true; tenants: string[] } | { ok: false; reason: string }

/** Parses WORKER_TENANTS. Unset → default tenant only; empty or malformed → refusal. */
export const parseWorkerTenants = (raw: string | undefined): ParsedTenants => {
  if (raw === undefined) {
    return { ok: true, tenants: [DEFAULT_TENANT_ID] }
  }
  if (raw.trim() === "") {
    return { ok: false, reason: "WORKER_TENANTS is set but empty" }
  }
  const tenants: string[] = []
  for (const piece of raw.split(",")) {
    const id = piece.trim().toLowerCase()
    if (!UUID.test(id)) {
      return {
        ok: false,
        reason: `WORKER_TENANTS has a value that is not a UUID: ${JSON.stringify(piece.trim())}`,
      }
    }
    if (!tenants.includes(id)) {
      tenants.push(id)
    }
  }
  return { ok: true, tenants }
}

/**
 * The drift sweep writes assurance_runs, which has no tenant_id and no RLS yet,
 * so it runs for the default tenant only. Hard-coded on purpose: no setting can
 * point it at another tenant's evidence.
 */
export const assuranceTenants = (allow: readonly string[]): string[] =>
  allow.includes(DEFAULT_TENANT_ID) ? [DEFAULT_TENANT_ID] : []

/** The start line both humans and the hourly check read. */
export const workerTenantsLine = (allow: readonly string[]): string => {
  const assurance = assuranceTenants(allow)
  return `worker-tenants: allow=${allow.join(",")} assurance=${assurance.length > 0 ? assurance.join(",") : "none"}`
}

/** Allow-list ∩ tenants with an active token (mcp_tokens is a global table). */
export const resolveSweepTenants = async (
  db: Transaction,
  allow: readonly string[],
): Promise<string[]> => {
  const res = await db.execute(
    sql`select distinct tenant_id::text as tenant from mcp_tokens where revoked_at is null`,
  )
  const active = new Set((res.rows as { tenant: string }[]).map((r) => r.tenant.toLowerCase()))
  return allow.filter((t) => active.has(t) || t === DEFAULT_TENANT_ID)
}

export type LockOutcome<T> = { ran: true; value: T } | { ran: false }

/**
 * Runs `fn` iff this instance wins a transaction-scoped advisory lock. The lock
 * lives on one pinned connection and is released by commit or rollback, so a
 * crash cannot orphan it (a session lock released on another pooled connection
 * would wedge the sweep forever).
 */
export const runUnderXactLock = async <T>(
  db: Database,
  key: number,
  fn: () => Promise<T>,
): Promise<LockOutcome<T>> =>
  db.transaction(async (tx) => {
    const res = await tx.execute(sql`select pg_try_advisory_xact_lock(${key}) as locked`)
    const locked = (res.rows[0] as { locked?: boolean } | undefined)?.locked === true
    if (!locked) {
      return { ran: false }
    }
    return { ran: true, value: await fn() }
  })

/** Same lock, but the transaction also carries the tenant context (GUC + app role). */
export const runTenantUnderXactLock = async <T>(
  db: Database,
  tenantId: string,
  key: number,
  fn: (tx: Transaction) => Promise<T>,
): Promise<LockOutcome<T>> =>
  withTenant(db, tenantId, async (tx) => {
    const res = await tx.execute(sql`select pg_try_advisory_xact_lock(${key}) as locked`)
    const locked = (res.rows[0] as { locked?: boolean } | undefined)?.locked === true
    if (!locked) {
      return { ran: false as const }
    }
    return { ran: true as const, value: await fn(tx) }
  })
