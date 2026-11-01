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
];
