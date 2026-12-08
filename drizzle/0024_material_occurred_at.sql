SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Fails fast on a live table instead of queueing writes (and, for chunks,
-- searches) behind an open ingest; a failed run rolls back and is rerun.
-- When the event happened and what it stands for, for a material ingested
-- without a source. Nullable, no default: a catalog change, no rewrite.
ALTER TABLE "materials" ADD COLUMN "occurred_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "materials" ADD COLUMN "knowledge_type" text;