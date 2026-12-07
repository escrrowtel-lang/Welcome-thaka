// Tracks which Telegram update IDs have been fully handled, per bot. Redelivered
// updates (for example after a restart) are skipped instead of being processed twice.

export function hasProcessedUpdate(db, botKey, updateId) {
  return db.prepare('SELECT 1 AS x FROM processed_updates_by_bot WHERE bot_key = ? AND update_id = ?')
    .get(botKey, updateId) !== undefined;
}

export function markUpdateProcessed(db, botKey, updateId, now = Date.now()) {
  db.prepare('INSERT OR IGNORE INTO processed_updates_by_bot (bot_key, update_id, processed_at) VALUES (?, ?, ?)')
    .run(botKey, updateId, now);
}
