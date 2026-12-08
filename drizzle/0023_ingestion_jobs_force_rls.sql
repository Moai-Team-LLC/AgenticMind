-- ingestion_jobs had row-level security enabled but not forced, so its owner
-- read every tenant's jobs, payload text included. Every stage, and the claim
-- itself, runs under the job's tenant (withTenant), so forcing changes nothing
-- for the worker; it holds the owner to the same policy as the other tenant tables.
ALTER TABLE "ingestion_jobs" FORCE ROW LEVEL SECURITY;
