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
    name: 'auto_accept_on_dm_failure',
    // Additive only. Opt-in per destination (default off): existing destinations
    // keep today's behaviour (never auto-approved) unless an admin turns this on.
    // When on, a request whose welcome DM still cannot be delivered after a retry
    // is approved automatically so the user is not stuck outside the chat.
    up: `
      ALTER TABLE destinations ADD COLUMN auto_accept_on_dm_failure INTEGER NOT NULL DEFAULT 0
        CHECK (auto_accept_on_dm_failure IN (0, 1));

      -- Needed to retry the DM later and, if it still fails, to approve the request.
      ALTER TABLE join_requests ADD COLUMN user_chat_id TEXT;
      ALTER TABLE join_requests ADD COLUMN first_name TEXT;
      ALTER TABLE join_requests ADD COLUMN last_name TEXT;
      ALTER TABLE join_requests ADD COLUMN dm_attempts INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE join_requests ADD COLUMN next_retry_at INTEGER;
      ALTER TABLE join_requests ADD COLUMN auto_accepted_at INTEGER;
      CREATE INDEX join_requests_next_retry ON join_requests (next_retry_at)
        WHERE next_retry_at IS NOT NULL;
    `,
  },
  {
    version: 5,
    name: 'broadcast_includes_join_request_dms',
    // Additive only. From now on, a user whose welcome DM is actually
    // delivered (join-request flow) is added to bot_users, same as someone
    // who messaged the bot directly, so broadcasts reach them too. This
    // backfills everyone that was already true for, from existing history.
    up: `
      INSERT INTO bot_users (user_id, username, first_seen_at, last_seen_at, blocked_at)
      SELECT jr.user_id, jr.username, MIN(jr.dm_attempted_at), MAX(jr.dm_attempted_at), NULL
      FROM join_requests jr
      WHERE jr.dm_status = 'sent' AND jr.dm_attempted_at IS NOT NULL
      GROUP BY jr.user_id
      ON CONFLICT (user_id) DO NOTHING;
    `,
  },
];
