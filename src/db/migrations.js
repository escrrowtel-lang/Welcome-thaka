// Versioned, append-only migrations. NEVER edit a migration that has shipped;
// add a new entry with the next version number instead. Migrations must not
// drop tables or delete rows.

export const MIGRATIONS = [
  {
    version: 1,
    name: 'initial_schema',
    up: `
      CREATE TABLE settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      -- Each Telegram group/channel the bot manages. At most five rows may be
      -- active (archived = 0); the limit is enforced in the repository layer.
      -- Archived rows are kept so historical statistics remain intact.
      CREATE TABLE destinations (
        id                              INTEGER PRIMARY KEY,
        chat_id                         TEXT NOT NULL,
        title                           TEXT NOT NULL,
        username                        TEXT,
        enabled                         INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        archived                        INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
        welcome_text                    TEXT,
        welcome_image_file_id           TEXT,
        welcome_image_backup_chat_id    TEXT,
        welcome_image_backup_message_id INTEGER,
        extra_url                       TEXT,
        button_label                    TEXT,
        created_at                      INTEGER NOT NULL,
        updated_at                      INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX destinations_active_chat
        ON destinations (chat_id) WHERE archived = 0;

      -- Telegram update IDs already handled. Prevents double processing when
      -- getUpdates redelivers an update (e.g. after a restart).
      CREATE TABLE processed_updates (
        update_id    INTEGER PRIMARY KEY,
        processed_at INTEGER NOT NULL
      );

      -- One row per join request. The UNIQUE key makes a repeated update for the
      -- same request a no-op. Only minimal user data is stored.
      CREATE TABLE join_requests (
        id              INTEGER PRIMARY KEY,
        destination_id  INTEGER NOT NULL REFERENCES destinations (id),
        user_id         TEXT NOT NULL,
        username        TEXT,
        requested_at    INTEGER NOT NULL,
        dm_status       TEXT NOT NULL DEFAULT 'pending'
                        CHECK (dm_status IN ('pending', 'sent', 'failed', 'skipped')),
        dm_reason       TEXT,
        dm_error        TEXT,
        dm_attempted_at INTEGER,
        created_at      INTEGER NOT NULL,
        UNIQUE (destination_id, user_id, requested_at)
      );
      CREATE INDEX join_requests_destination_time
        ON join_requests (destination_id, requested_at);
      CREATE INDEX join_requests_time ON join_requests (requested_at);

      -- Users who have messaged the bot privately. Only these users are eligible
      -- for broadcasts, because Telegram only lets bots message users who have
      -- started them.
      CREATE TABLE bot_users (
        user_id       TEXT PRIMARY KEY,
        username      TEXT,
        first_seen_at INTEGER NOT NULL,
        last_seen_at  INTEGER NOT NULL,
        blocked_at    INTEGER
      );

      CREATE TABLE broadcasts (
        id            INTEGER PRIMARY KEY,
        admin_id      TEXT NOT NULL,
        kind          TEXT NOT NULL CHECK (kind IN ('text', 'photo')),
        text          TEXT,
        photo_file_id TEXT,
        status        TEXT NOT NULL
                      CHECK (status IN ('draft', 'sending', 'completed', 'cancelled', 'interrupted')),
        total         INTEGER NOT NULL DEFAULT 0,
        sent          INTEGER NOT NULL DEFAULT 0,
        failed        INTEGER NOT NULL DEFAULT 0,
        created_at    INTEGER NOT NULL,
        started_at    INTEGER,
        finished_at   INTEGER
      );
    `,
  },
  {
    version: 2,
    name: 'helper_bots',
    // Additive only: nothing is dropped. The old processed_updates table is kept
    // as-is; its rows are copied under bot_key 'primary'.
    up: `
      -- Helper bots. The token is stored encrypted (see src/security/secrets.js).
      -- A removed bot keeps its row (status 'removed', token blanked) so history stays linked.
      CREATE TABLE bots (
        id            INTEGER PRIMARY KEY,
        label         TEXT NOT NULL,
        token_enc     TEXT,
        token_hint    TEXT,
        telegram_id   TEXT,
        username      TEXT,
        status        TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active', 'invalid', 'removed')),
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX bots_telegram_active
        ON bots (telegram_id) WHERE status <> 'removed';

      -- Update de-duplication per bot. Update IDs from different bots overlap.
      CREATE TABLE processed_updates_by_bot (
        bot_key      TEXT NOT NULL,
        update_id    INTEGER NOT NULL,
        processed_at INTEGER NOT NULL,
        PRIMARY KEY (bot_key, update_id)
      );
      INSERT INTO processed_updates_by_bot (bot_key, update_id, processed_at)
        SELECT 'primary', update_id, processed_at FROM processed_updates;

      -- Which bot received each join request (for history). NULL = rows from before v2.
      ALTER TABLE join_requests ADD COLUMN bot_key TEXT;
    `,
  },
  {
    version: 3,
    name: 'welcome_video_and_second_button',
    // Additive only. Existing rows keep their photo and their first link button.
    up: `
      ALTER TABLE destinations ADD COLUMN welcome_media_type TEXT NOT NULL DEFAULT 'photo'
        CHECK (welcome_media_type IN ('photo', 'video'));
      ALTER TABLE destinations ADD COLUMN button2_label TEXT;
      ALTER TABLE destinations ADD COLUMN button2_url TEXT;
    `,
  },
  {
    version: 4,
    name: 'boards',
    // Five independent boards. Each board has its own bot token and its own
    // destinations, join requests, users, broadcasts, start message and helper
    // bots. Rows are tagged with board_no. Global values use board_no 0 (settings).
    up: `
      CREATE TABLE boards (
        board_no    INTEGER PRIMARY KEY CHECK (board_no BETWEEN 1 AND 5),
        label       TEXT NOT NULL,
        token_enc   TEXT,
        token_hint  TEXT,
        telegram_id TEXT,
        username    TEXT,
        status      TEXT NOT NULL DEFAULT 'empty',
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      INSERT INTO boards (board_no, label, status, created_at, updated_at) VALUES
        (1, 'Board 1', 'empty', 0, 0),
        (2, 'Board 2', 'empty', 0, 0),
        (3, 'Board 3', 'empty', 0, 0),
        (4, 'Board 4', 'empty', 0, 0),
        (5, 'Board 5', 'empty', 0, 0);

      ALTER TABLE destinations ADD COLUMN board_no INTEGER NOT NULL DEFAULT 1;
      DROP INDEX destinations_active_chat;
      CREATE UNIQUE INDEX destinations_active_chat
        ON destinations (board_no, chat_id) WHERE archived = 0;

      ALTER TABLE join_requests ADD COLUMN board_no INTEGER NOT NULL DEFAULT 1;
      CREATE INDEX join_requests_board_time ON join_requests (board_no, requested_at);

      ALTER TABLE broadcasts ADD COLUMN board_no INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE bots ADD COLUMN board_no INTEGER NOT NULL DEFAULT 1;

      CREATE TABLE bot_users_v4 (
        board_no      INTEGER NOT NULL DEFAULT 1,
        user_id       TEXT NOT NULL,
        username      TEXT,
        first_seen_at INTEGER NOT NULL,
        last_seen_at  INTEGER NOT NULL,
        blocked_at    INTEGER,
        PRIMARY KEY (board_no, user_id)
      );
      INSERT INTO bot_users_v4 (board_no, user_id, username, first_seen_at, last_seen_at, blocked_at)
        SELECT 1, user_id, username, first_seen_at, last_seen_at, blocked_at FROM bot_users;
      DROP TABLE bot_users;
      ALTER TABLE bot_users_v4 RENAME TO bot_users;

      CREATE TABLE settings_v4 (
        key      TEXT NOT NULL,
        board_no INTEGER NOT NULL DEFAULT 0,
        value    TEXT NOT NULL,
        PRIMARY KEY (key, board_no)
      );
      INSERT INTO settings_v4 (key, board_no, value) SELECT key, 0, value FROM settings;
      DROP TABLE settings;
      ALTER TABLE settings_v4 RENAME TO settings;
    `,
  },
  {
    version: 5,
    name: 'postgres_rollback_marker',
    // Postgres only (see the Supabase migration history). No SQLite change.
    up: 'SELECT 1;',
  },
  {
    version: 6,
    name: 'postgres_board_primary_keys',
    // Postgres only: settings (key, board_no) and bot_users (board_no, user_id).
    // SQLite already has these keys from version 4.
    up: 'SELECT 1;',
  },
  {
    version: 7,
    name: 'share_button_label',
    // Name of the Share button on the welcome message (default "📤 Share" when null).
    up: 'ALTER TABLE destinations ADD COLUMN share_label TEXT;',
  },
  {
    version: 8,
    name: 'second_welcome_media',
    // Optional second welcome media (photo or video). The first stays in destinations.welcome_*.
    // When both exist, they are sent together as one album, then the text with buttons.
    up: `
      CREATE TABLE welcome_media_extra (
        destination_id     INTEGER PRIMARY KEY REFERENCES destinations(id),
        media_type         TEXT NOT NULL,
        file_id            TEXT NOT NULL,
        backup_chat_id     TEXT,
        backup_message_id  INTEGER,
        updated_at         INTEGER NOT NULL
      );
    `,
  },
  {
    version: 9,
    name: 'share_button_link',
    // Optional own link for the Share button (default: Telegram's share action when null).
    up: 'ALTER TABLE destinations ADD COLUMN share_url TEXT;',
  },
  {
    version: 10,
    name: 'join_request_dm_retry',
    // Lets a failed welcome DM be retried later instead of staying pending forever.
    // user_chat_id/first_name/last_name are captured at request time so a retry, run
    // long after the original Telegram update is gone, can still DM and render the
    // template. dm_attempts/next_retry_at drive the retry scheduler; auto_accepted_at
    // records when a request was approved after DM delivery kept failing.
    up: `
      ALTER TABLE join_requests ADD COLUMN user_chat_id TEXT;
      ALTER TABLE join_requests ADD COLUMN first_name TEXT;
      ALTER TABLE join_requests ADD COLUMN last_name TEXT;
      ALTER TABLE join_requests ADD COLUMN dm_attempts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE join_requests ADD COLUMN next_retry_at INTEGER;
      ALTER TABLE join_requests ADD COLUMN auto_accepted_at INTEGER;
      CREATE INDEX join_requests_next_retry ON join_requests (next_retry_at) WHERE next_retry_at IS NOT NULL;
    `,
  },
  {
    version: 11,
    name: 'scheduled_deletes',
    // Messages the bot must delete later (welcome media that vanishes after a minute).
    // Stored so a restart does not leave them in users' chats.
    up: `
      CREATE TABLE scheduled_deletes (
        id         INTEGER PRIMARY KEY,
        board_no   INTEGER NOT NULL,
        chat_id    TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        delete_at  INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX scheduled_deletes_due ON scheduled_deletes (delete_at);
    `,
  },
  {
    version: 12,
    name: 'approve_retry',
    // Bug fix: a welcome DM could be delivered (or correctly skipped) and then the
    // approve call itself fail (rate limit, network blip, Telegram error) — until
    // now that silently dropped the request forever: no error shown
    // to the admin, no retry, and it was invisible to the DM-backlog tooling since
    // dm_status was already 'sent'/'skipped', not 'failed'. approve_pending/
    // approve_attempts let the retry scheduler retry just the approve call (without
    // re-sending the DM) and give up loudly (logged) after a few tries instead of
    // silently. See queueStuckApprovals for recovering requests this already hit.
    up: `
      ALTER TABLE join_requests ADD COLUMN approve_pending INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE join_requests ADD COLUMN approve_attempts INTEGER NOT NULL DEFAULT 0;
    `,
  },
];
