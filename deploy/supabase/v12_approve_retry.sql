-- Supabase (schema welcome_thaka), migration version 12: retry the approve call
-- itself (not just the welcome DM) when it fails after the DM went out.
-- Run this in the Supabase SQL editor before deploying code that expects it.

BEGIN;

ALTER TABLE welcome_thaka.join_requests ADD COLUMN IF NOT EXISTS approve_pending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE welcome_thaka.join_requests ADD COLUMN IF NOT EXISTS approve_attempts INTEGER NOT NULL DEFAULT 0;

INSERT INTO welcome_thaka.schema_migrations (version, name, applied_at)
VALUES (12, 'approve_retry', (extract(epoch from now()) * 1000)::bigint)
ON CONFLICT (version) DO NOTHING;

COMMIT;
