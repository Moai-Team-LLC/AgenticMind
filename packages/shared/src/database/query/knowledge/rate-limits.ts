/**
 * Fixed-window rate limiter on Postgres — one atomic upsert per call, no Redis.
 * A row's window resets when it's older than `windowSeconds`; otherwise the
 * counter increments. `allowed` is false once the count exceeds `limit`.
 *
 * The stored key is qualified by the current tenant. `rate_limits.key` is the
 * primary key across all tenants while the table is under row-level security,
 * so an unqualified key let one principal's bucket in tenant A collide with its
 * bucket in tenant B: the upsert hit A's row from B and failed the RLS check
 * (42501), aborting the caller's transaction. Counting per tenant keeps every
 * tenant's buckets apart without a schema change.
 */

import type { Transaction } from "@agenticmind/shared/database/client"

import { mapDatabaseError } from "@agenticmind/shared/database/database-error"
import { sql } from "drizzle-orm"
import { ResultAsync } from "neverthrow"

export const checkRateLimit = (props: {
  tx: Transaction
  key: string
  limit: number
  windowSeconds: number
}): ResultAsync<{ allowed: boolean; count: number }, ReturnType<typeof mapDatabaseError>> =>
  ResultAsync.fromPromise(
    (async () => {
      const res = await props.tx.execute(sql`
        INSERT INTO rate_limits (key, window_start, count)
        VALUES (
          coalesce(current_setting('app.current_tenant', true), '') || ':' || ${props.key},
          now(),
          1
        )
        ON CONFLICT (key) DO UPDATE SET
          count = CASE
            WHEN rate_limits.window_start < now() - make_interval(secs => ${props.windowSeconds})
            THEN 1 ELSE rate_limits.count + 1 END,
          window_start = CASE
            WHEN rate_limits.window_start < now() - make_interval(secs => ${props.windowSeconds})
            THEN now() ELSE rate_limits.window_start END
        RETURNING count`)
      const row = res.rows[0] as { count: number } | undefined
      const count = row?.count ?? 0
      return { allowed: count <= props.limit, count }
    })(),
    mapDatabaseError,
  )
