#!/usr/bin/env bash
# Dumps the Supabase Postgres database used by Welcome Thaka to a local file on
# this VPS. This only READS from Supabase via pg_dump — it never deletes,
# modifies, or truncates anything there. Safe to run any time, as often as
# you like, while the bot keeps running normally.
#
# Usage:
#   bash /opt/welcome-thaka/deploy/backup-supabase.sh
#
# Requires the Postgres client tools (for pg_dump). Install once with:
#   apt install -y postgresql-client
#
# To run it automatically, e.g. once a day at 3am IST (21:30 UTC), add this
# line with `crontab -e`:
#   30 21 * * * /opt/welcome-thaka/deploy/backup-supabase.sh >> /var/log/welcome-thaka-backup.log 2>&1
#
# This script does NOT delete old backup files on its own — they accumulate in
# BACKUP_DIR until you clear out old ones yourself, so disk usage is something
# you control, not something this script decides for you.
#
# To restore a backup (disaster recovery ONLY — this can overwrite existing
# rows if the schema already has data, so double-check DATABASE_URL first):
#   gunzip -c backups/supabase/welcome_thaka-<timestamp>.sql.gz | psql "$DATABASE_URL"

set -euo pipefail

APP_DIR="${APP_DIR:-/opt/welcome-thaka}"
BACKUP_DIR="${BACKUP_DIR:-$APP_DIR/backups/supabase}"

cd "$APP_DIR"

if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is not set (checked the environment and $APP_DIR/.env)." >&2
  echo "This bot is not configured to use Supabase, so there is nothing to back up." >&2
  exit 1
fi

if ! command -v pg_dump >/dev/null 2>&1; then
  echo "pg_dump was not found. Install it with: apt install -y postgresql-client" >&2
  exit 1
fi

SCHEMA="${DATABASE_SCHEMA:-welcome_thaka}"
mkdir -p "$BACKUP_DIR"
STAMP="$(date -u +%Y-%m-%dT%H-%M-%SZ)"
OUT_FILE="$BACKUP_DIR/welcome_thaka-$STAMP.sql.gz"

echo "==> Dumping schema \"$SCHEMA\" from Supabase to $OUT_FILE"
pg_dump "$DATABASE_URL" --schema="$SCHEMA" --no-owner --no-privileges | gzip > "$OUT_FILE"

echo "==> Done: $(du -h "$OUT_FILE" | cut -f1) written"
echo "==> Backups currently in $BACKUP_DIR:"
ls -lh "$BACKUP_DIR"
