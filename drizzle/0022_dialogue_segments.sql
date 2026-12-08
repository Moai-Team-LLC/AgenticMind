SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Fails fast on a live table instead of queueing writes (and, for chunks,
-- searches) behind an open ingest; a failed run rolls back and is rerun.
ALTER TABLE "chunks" ADD COLUMN "segment_from" integer;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "segment_to" integer;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "start_ms" bigint;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "end_ms" bigint;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "speaker" text;