-- Supabase (schema welcome_thaka), migration version 6.
-- Run this right before deploying the boards code, never before the old code is stopped:
--   settings must be unique on (key, board_no) and bot_users on (board_no, user_id).
-- Existing rows are kept: settings get board_no 0 (global), bot_users get board_no 1.

BEGIN;

ALTER TABLE welcome_thaka.settings DROP CONSTRAINT settings_pkey;
ALTER TABLE welcome_thaka.settings ADD PRIMARY KEY (key, board_no);

ALTER TABLE welcome_thaka.bot_users DROP CONSTRAINT bot_users_pkey;
ALTER TABLE welcome_thaka.bot_users ADD PRIMARY KEY (board_no, user_id);

INSERT INTO welcome_thaka.schema_migrations (version, name, applied_at)
VALUES (6, 'board_primary_keys', (extract(epoch from now()) * 1000)::bigint)
ON CONFLICT (version) DO NOTHING;

COMMIT;
