// Tracks which Telegram update IDs have been fully handled. Redelivered updates
// (for example after a restart) are skipped instead of being processed twice.

export function hasProcessedUpdate(db, updateId) {
  return db.prepare('SELECT 1 AS x FROM processed_updates WHERE update_id = ?').get(updateId) !== undefined;
}

export function markUpdateProcessed(db, updateId, now = Date.now()) {
  db.prepare('INSERT OR IGNORE INTO processed_updates (update_id, processed_at) VALUES (?, ?)')
    .run(updateId, now);
}
