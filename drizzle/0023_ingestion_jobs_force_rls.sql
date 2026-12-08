SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Fails fast on a live table instead of queueing writes (and, for chunks,
-- searches) behind an open ingest; a failed run rolls back and is rerun.
-- ingestion_jobs had row-level security enabled but not forced, so its owner
-- read every tenant's jobs, payload text included. Every stage, and the claim
-- itself, runs under the job's tenant (withTenant), so forcing changes nothing
-- for the worker; it holds the owner to the same policy as the other tenant tables.
ALTER TABLE "ingestion_jobs" FORCE ROW LEVEL SECURITY;
