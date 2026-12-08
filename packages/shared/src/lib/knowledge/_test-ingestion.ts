/**
 * Test-only helper: the tenants that hold unfinished ingestion jobs, read on the
 * test's own connection (a superuser, so it sees every tenant). The runner
 * claims inside one allowed tenant at a time — in production the worker's
 * WORKER_TENANTS — so a test that queues jobs in several tenants hands it this
 * list instead.
 */
import type { Database } from "@agenticmind/shared/database/client"

import { sql } from "drizzle-orm"

export const pendingJobTenants = (db: Database) => async (): Promise<string[]> => {
  const res = await db.execute(
    sql`select distinct tenant_id::text as tenant from ingestion_jobs where stage <> 'done'`,
  )
  return (res.rows as { tenant: string }[]).map((r) => r.tenant)
}
