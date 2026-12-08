// oxlint-disable node/no-process-env
// oxlint-disable import/no-unassigned-import
import "@agenticmind/shared/lib/knowledge/_test-env"
import type * as RtRoleHelper from "@agenticmind/shared/database/_test-rt-role"
import type { Transaction } from "@agenticmind/shared/database/client"

import { createClient, withTenant } from "@agenticmind/shared/database/client"
import { EMBEDDING_DIMENSIONS } from "@agenticmind/shared/database/schema/knowledge/_config"
import { DEFAULT_TENANT_ID } from "@agenticmind/shared/database/schema/knowledge/_tenant"
import { runIngestionTick } from "@agenticmind/shared/lib/knowledge/ingestion-runner"
import { upsertSource } from "@agenticmind/shared/lib/knowledge/source-upsert"
import { databaseSettings } from "@agenticmind/shared/settings/database-settings"
import { sql } from "drizzle-orm"
import { okAsync } from "neverthrow"
import { randomUUID } from "node:crypto"
import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import type * as DriftHandler from "@/jobs/assurance-drift/handler"
import type * as FeedbackHandler from "@/jobs/knowledge-feedback/handler"

import {
  assuranceTenants,
  parseWorkerTenants,
  resolveIngestionTenants,
  resolveSweepTenants,
  runUnderXactLock,
  workerTenantsLine,
} from "./tenants"

/**
 * The worker's tenant allow-list. Pure parsing runs everywhere; the database
 * block runs the sweeps as a production-shaped runtime login (empty default
 * tenant), so anything that touched a tenant table outside a tenant would fail
 * with 22P02 instead of passing quietly.
 */

const A = "aaaaaaaa-0000-4000-8000-00000000000a"
const B = "bbbbbbbb-0000-4000-8000-00000000000b"
const C = "cccccccc-0000-4000-8000-00000000000c"

describe("WORKER_TENANTS parsing", () => {
  it("unset means the default tenant only", () => {
    // Explicit on purpose: this models the variable being absent from the environment.
    // oxlint-disable-next-line unicorn/no-useless-undefined
    expect(parseWorkerTenants(undefined)).toEqual({ ok: true, tenants: [DEFAULT_TENANT_ID] })
  })

  it("parses, trims, lowercases and de-duplicates", () => {
    expect(parseWorkerTenants(` ${A.toUpperCase()} ,${B},${A}`)).toEqual({
      ok: true,
      tenants: [A, B],
    })
  })

  it.each([
    ["empty", "", "WORKER_TENANTS is set but empty"],
    ["blank", "   ", "WORKER_TENANTS is set but empty"],
    ["not a uuid", "tenant-a", 'WORKER_TENANTS has a value that is not a UUID: "tenant-a"'],
    ["empty item", `${A},,${B}`, 'WORKER_TENANTS has a value that is not a UUID: ""'],
    ["trailing comma", `${A},`, 'WORKER_TENANTS has a value that is not a UUID: ""'],
  ])("refuses %s", (_label, raw, reason) => {
    expect(parseWorkerTenants(raw)).toEqual({ ok: false, reason })
  })
})

describe("assurance tenants", () => {
  it("runs only for the default tenant, even when other tenants are allowed", () => {
    expect(assuranceTenants([DEFAULT_TENANT_ID, B])).toEqual([DEFAULT_TENANT_ID])
    expect(assuranceTenants([B, DEFAULT_TENANT_ID])).toEqual([DEFAULT_TENANT_ID])
    expect(assuranceTenants([A, B])).toEqual([])
  })

  it("prints the start line", () => {
    expect(workerTenantsLine([A, DEFAULT_TENANT_ID])).toBe(
      `worker-tenants: allow=${A},${DEFAULT_TENANT_ID} assurance=${DEFAULT_TENANT_ID}`,
    )
    expect(workerTenantsLine([A])).toBe(`worker-tenants: allow=${A} assurance=none`)
  })
})

const DB_URL = process.env.DATABASE_URL ?? ""

describe.skipIf(DB_URL === "")("worker sweeps per tenant (live database)", () => {
  const ROLE = "rt_worker_test"
  const MARKER = `worker-test-${randomUUID()}`
  const jtis = [randomUUID(), randomUUID(), randomUUID()]
  let admin: Pool
  let rtDb: ReturnType<typeof createClient>
  const savedAppRole = databaseSettings.DATABASE_APP_ROLE
  // Loaded lazily: they import through the app alias, which only the database
  // runtime (bun) resolves; the plain vitest job never reaches this block.
  let handler: typeof FeedbackHandler
  let drift: typeof DriftHandler
  let rtHelper: typeof RtRoleHelper

  beforeAll(async () => {
    handler = await import("@/jobs/knowledge-feedback/handler")
    drift = await import("@/jobs/assurance-drift/handler")
    rtHelper = await import("@agenticmind/shared/database/_test-rt-role")
    admin = new Pool({ connectionString: DB_URL, max: 2 })
    const rtUrl = await rtHelper.provisionRtRole(admin, ROLE)
    rtDb = createClient(rtUrl)
    // Production shape: withTenant also downgrades to the app role.
    ;(databaseSettings as { DATABASE_APP_ROLE?: string }).DATABASE_APP_ROLE = rtHelper.TEST_APP_ROLE
    // A and B hold active tokens; C's token is revoked.
    const expires = new Date(Date.now() + 86_400_000).toISOString()
    await admin.query(
      `insert into mcp_tokens (jti, user_uuid, label, expires_at, tenant_id, revoked_at)
       values ($1, 'worker-test', $4, $5::timestamptz, $6, null),
              ($2, 'worker-test', $4, $5::timestamptz, $7, null),
              ($3, 'worker-test', $4, $5::timestamptz, $8, now())`,
      [jtis[0], jtis[1], jtis[2], MARKER, expires, A, B, C],
    )
  }, 30_000)

  const sourcesToDrop: string[] = []

  afterAll(async () => {
    ;(databaseSettings as { DATABASE_APP_ROLE?: string }).DATABASE_APP_ROLE = savedAppRole
    for (const id of sourcesToDrop) {
      await admin.query(
        "delete from materials where id in (select material_id from source_revisions where source_id = $1::uuid)",
        [id],
      )
      await admin.query("delete from knowledge_sources where id = $1::uuid", [id])
    }
    await admin.query("delete from mcp_tokens where jti = any($1::text[])", [jtis])
    await admin.query("delete from guard_events where reason = $1", [MARKER])
    await (rtDb as unknown as { $client: Pool }).$client.end()
    await rtHelper.dropRtRole(admin, ROLE)
    await admin.end()
  })

  it("sweep tenants = allow-list ∩ active tokens (default tenant always when allowed)", async () => {
    expect(await resolveSweepTenants(rtDb, [A])).toEqual([A])
    expect(await resolveSweepTenants(rtDb, [A, DEFAULT_TENANT_ID])).toEqual([A, DEFAULT_TENANT_ID])
    expect(await resolveSweepTenants(rtDb, [C])).toEqual([])
    expect(await resolveSweepTenants(rtDb, [A, B])).toEqual([A, B])
  })

  it("A allowed, B not: sweeps write only into A, B gets zero calls", async () => {
    const calls: { tenant: string | null; kind: string }[] = []
    const fakeStep = (kind: "builder" | "promoter" | "consolidator") => {
      return {
        kind,
        run: async (tx: Transaction) => {
          const res = await tx.execute(
            sql`select current_setting('app.current_tenant', true) as tenant`,
          )
          calls.push({ tenant: (res.rows[0] as { tenant: string | null }).tenant, kind })
          await tx.execute(
            sql`insert into guard_events (tool, reason) values (${`sweep-${kind}`}, ${MARKER})`,
          )
          return { ok: true as const, scanned: 1, detail: "fake" }
        },
      }
    }
    const lines: string[] = []
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "))
    })
    try {
      const tenants = await resolveSweepTenants(rtDb, [A])
      await handler.runKnowledgeFeedbackSweep(rtDb, tenants, [
        fakeStep("builder"),
        fakeStep("promoter"),
        fakeStep("consolidator"),
      ])
    } finally {
      spy.mockRestore()
    }
    console.log(lines.filter((l) => l.startsWith("sweep ")).join("\n"))
    expect(calls.map((c) => c.tenant)).toEqual([A, A, A])
    expect(calls.filter((c) => c.tenant === B)).toHaveLength(0)
    const written = await admin.query<{ tenant: string; n: number }>(
      "select tenant_id::text as tenant, count(*)::int as n from guard_events where reason = $1 group by 1",
      [MARKER],
    )
    expect(written.rows).toEqual([{ tenant: A, n: 3 }])
    for (const kind of ["builder", "promoter", "consolidator"]) {
      expect(lines).toContain(`sweep tenant=${A} kind=${kind} scanned=1 fake`)
    }
  })

  it("the real sweep steps run under the runtime login without leaving the tenant", async () => {
    const lines: string[] = []
    const errors: string[] = []
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "))
    })
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "))
    })
    let log: Awaited<ReturnType<typeof handler.runKnowledgeFeedbackSweep>>
    try {
      log = await handler.runKnowledgeFeedbackSweep(rtDb, [A])
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
    console.log(lines.filter((l) => l.startsWith("sweep ")).join("\n"))
    expect(errors, errors.join("\n")).toEqual([])
    expect(log.length, `steps: ${log.map((e) => e.kind).join(",")}`).toBeGreaterThan(0)
    expect(log.every((e) => e.ok && e.tenant === A)).toBe(true)
  })

  it("a step that throws a failed query logs its class and SQLSTATE, not the params", async () => {
    // Postgres quotes the rejected value and drizzle lists the params: both would
    // Put this tenant text into the worker log, which row-level security does not cover.
    const secret = `SECRET ${MARKER}`
    const errors: string[] = []
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "))
    })
    const lines: string[] = []
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "))
    })
    let log: Awaited<ReturnType<typeof handler.runKnowledgeFeedbackSweep>>
    try {
      log = await handler.runKnowledgeFeedbackSweep(
        rtDb,
        [A],
        [
          {
            kind: "builder",
            run: async (tx: Transaction) => {
              await tx.execute(sql`select ${secret}::uuid as id`)
              return { ok: true as const, scanned: 1, detail: "unreachable" }
            },
          },
        ],
      )
    } finally {
      errSpy.mockRestore()
      logSpy.mockRestore()
    }
    expect(errors.join("\n")).not.toContain("SECRET")
    expect(lines.join("\n")).not.toContain("SECRET")
    expect(errors).toEqual([
      `sweep tenant=${A} kind=builder failed: DrizzleQueryError sqlstate=22P02`,
    ])
    expect(log).toEqual([
      { tenant: A, kind: "builder", ok: false, message: "DrizzleQueryError sqlstate=22P02" },
    ])
  })

  it("assurance drift runs for the default tenant only, never for B", async () => {
    const seen: { arg: string; guc: string | null }[] = []
    const sweep = async (tx: Transaction, tenant: string): Promise<void> => {
      const res = await tx.execute(sql`select current_setting('app.current_tenant', true) as t`)
      seen.push({ arg: tenant, guc: (res.rows[0] as { t: string | null }).t })
    }
    const both = await drift.runAssuranceDriftForAllowed(
      rtDb,
      [DEFAULT_TENANT_ID, B],
      4_242_901,
      sweep,
    )
    expect(both).toEqual({ tenants: [DEFAULT_TENANT_ID], ran: true })
    expect(seen).toEqual([{ arg: DEFAULT_TENANT_ID, guc: DEFAULT_TENANT_ID }])
    const onlyB = await drift.runAssuranceDriftForAllowed(rtDb, [B], 4_242_901, sweep)
    expect(onlyB).toEqual({ tenants: [], ran: false })
    expect(seen).toHaveLength(1)
  })

  it("the sweep lock is transaction-scoped: a concurrent run skips, nothing is left held", async () => {
    const KEY = 4_242_902
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered: (() => void) | undefined
    const inside = new Promise<void>((resolve) => {
      entered = resolve
    })
    const first = runUnderXactLock(rtDb, KEY, async () => {
      entered?.()
      await gate
      return "first"
    })
    await inside
    let secondCalled = false
    const second = await runUnderXactLock(rtDb, KEY, async () => {
      secondCalled = true
      return "second"
    })
    const heldDuring = await admin.query<{ n: number }>(
      "select count(*)::int as n from pg_locks where locktype = 'advisory' and objid = $1",
      [KEY],
    )
    release?.()
    expect(await first).toEqual({ ran: true, value: "first" })
    expect(second).toEqual({ ran: false })
    expect(secondCalled).toBe(false)
    expect(heldDuring.rows[0]?.n).toBe(1)
    const heldAfter = await admin.query<{ n: number }>(
      "select count(*)::int as n from pg_locks where locktype = 'advisory' and objid = $1",
      [KEY],
    )
    expect(heldAfter.rows[0]?.n).toBe(0)
    expect(await runUnderXactLock(rtDb, KEY, async () => "third")).toEqual({
      ran: true,
      value: "third",
    })
  })

  it("ingestion serves every tenant that holds or held a token, with WORKER_TENANTS unset", async () => {
    // What an unset WORKER_TENANTS parses to (see "unset means the default tenant only").
    const allow = { tenants: [DEFAULT_TENANT_ID] }
    const D = randomUUID()
    const served = await resolveIngestionTenants(rtDb, allow.tenants, D.toUpperCase())
    expect(served, `served: ${served.join(", ")}`).toEqual(
      expect.arrayContaining([DEFAULT_TENANT_ID, A, B, C, D]),
    )
    // Control: the sweeps stay on the allow-list.
    expect(await resolveSweepTenants(rtDb, allow.tenants)).toEqual([DEFAULT_TENANT_ID])
    // A malformed static key tenant is not served (the server refuses it anyway).
    expect(await resolveIngestionTenants(rtDb, allow.tenants, "not-a-uuid")).not.toContain(
      "not-a-uuid",
    )
  })

  it("a source revision of a tenant outside WORKER_TENANTS is indexed by the default worker", async () => {
    // What an unset WORKER_TENANTS parses to (see "unset means the default tenant only").
    const allow = { tenants: [DEFAULT_TENANT_ID] }
    const unit = Array.from({ length: EMBEDDING_DIMENSIONS }, (_v, i) => (i === 0 ? 1 : 0))
    const embed = (texts: string[]) => okAsync(texts.map(() => unit))
    const up = await withTenant(rtDb, B, async (tx) =>
      upsertSource(
        { tx, actorUuid: randomUUID(), scopes: ["knowledge:read", "knowledge:write"] },
        {
          source: { sourceType: "meeting", externalId: `worker-${randomUUID()}` },
          revision: { text: `${MARKER} accepted work of tenant B` },
        },
      ),
    )
    if (up.outcome !== "accepted") {
      throw new Error(`expected accepted, got ${up.outcome}`)
    }
    sourcesToDrop.push(up.sourceId)
    await runIngestionTick(
      {
        db: rtDb,
        workerId: `worker-test-${randomUUID()}`,
        tenants: async () => resolveIngestionTenants(rtDb, allow.tenants),
        embed,
      },
      50,
    )
    const job = await admin.query<{ status: string; current: string | null }>(
      `select j.status, s.current_revision_id::text as current
       from ingestion_jobs j join knowledge_sources s on s.id = j.source_id
       where j.id = $1::uuid`,
      [up.jobId],
    )
    expect(job.rows[0]).toEqual({ status: "ready", current: up.revisionId })
  })
})
