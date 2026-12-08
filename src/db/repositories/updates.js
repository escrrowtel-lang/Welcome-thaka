// Tracks which Telegram update IDs have been fully handled, per bot. Redelivered
// updates (for example after a restart) are skipped instead of being processed twice.

export async function hasProcessedUpdate(db, botKey, updateId) {
  return (await db.get('SELECT 1 AS x FROM processed_updates_by_bot WHERE bot_key = ? AND update_id = ?',
    [botKey, updateId])) !== null;
}

export async function markUpdateProcessed(db, botKey, updateId, now = Date.now()) {
  await db.run(`INSERT INTO processed_updates_by_bot (bot_key, update_id, processed_at) VALUES (?, ?, ?)
                ON CONFLICT DO NOTHING`, [botKey, updateId, now]);
}
