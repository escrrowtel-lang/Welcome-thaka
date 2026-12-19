-- Supabase (schema welcome_thaka), migration version 10: DM retry + auto-accept backlog.
-- Run this in the Supabase SQL editor before deploying code that expects it.

BEGIN;

ALTER TABLE welcome_thaka.join_requests ADD COLUMN IF NOT EXISTS user_chat_id TEXT;
ALTER TABLE welcome_thaka.join_requests ADD COLUMN IF NOT EXISTS first_name TEXT;
ALTER TABLE welcome_thaka.join_requests ADD COLUMN IF NOT EXISTS last_name TEXT;
ALTER TABLE welcome_thaka.join_requests ADD COLUMN IF NOT EXISTS dm_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE welcome_thaka.join_requests ADD COLUMN IF NOT EXISTS next_retry_at BIGINT;
ALTER TABLE welcome_thaka.join_requests ADD COLUMN IF NOT EXISTS auto_accepted_at BIGINT;

CREATE INDEX IF NOT EXISTS join_requests_next_retry
  ON welcome_thaka.join_requests (next_retry_at) WHERE next_retry_at IS NOT NULL;

INSERT INTO welcome_thaka.schema_migrations (version, name, applied_at)
VALUES (10, 'join_request_dm_retry', (extract(epoch from now()) * 1000)::bigint)
ON CONFLICT (version) DO NOTHING;

COMMIT;
