/**
 * AgenticMind worker — Postgres-only, no broker. The single background task is
 * the Tier-4 compounding sweep, scheduled daily via a Postgres advisory lock
 * (see jobs/knowledge-feedback/worker.ts). Durable scheduling lives in Postgres
 * itself — there is no separate queue or message broker to run.
 *
 * Sweeps touch only the tenants in WORKER_TENANTS (default: the default tenant).
 */

import { enforceDbRoleGuard, ROLE_GUARD_EXIT_CODE } from "@agenticmind/shared/database/role-guard"

import { startAssuranceDriftScheduler } from "@/jobs/assurance-drift/worker"
import { startKnowledgeFeedbackScheduler } from "@/jobs/knowledge-feedback/worker"
import { parseWorkerTenants, workerTenantsLine } from "@/lib/tenants"
import { initTracing } from "@/tracing"

// The allow-list is configuration of this app, read at its composition root.
// oxlint-disable-next-line node/no-process-env
const tenants = parseWorkerTenants(process.env.WORKER_TENANTS)
if (!tenants.ok) {
  console.error(`refusing to start: ${tenants.reason}`)
  process.exit(ROLE_GUARD_EXIT_CODE)
}

// Multi-tenant boot guard (AGENTICMIND_REQUIRE_RLS=1): exits 78 unless
// row-level security provably holds for this login.
await enforceDbRoleGuard("worker")

console.log(workerTenantsLine(tenants.tenants))

// Register the OTLP trace exporter before scheduling, if configured (no-op otherwise).
initTracing()

const scheduler = startKnowledgeFeedbackScheduler(tenants.tenants)
const driftScheduler = startAssuranceDriftScheduler(tenants.tenants)

const shutdown = (): void => {
  console.log(`[WORKER] ${new Date().toISOString()}: shutting down…`)
  scheduler.stop()
  driftScheduler.stop()
  process.exit(0)
}
process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)

console.log(
  `[WORKER] ${new Date().toISOString()}: AgenticMind worker ready (Postgres-scheduled feedback + assurance-drift sweeps).`,
)
