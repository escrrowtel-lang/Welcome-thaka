// Users who have messaged the bot privately (broadcast recipients).

export async function upsertBotUser(db, { userId, username = null, now = Date.now() }) {
  await db.run(`
    INSERT INTO bot_users (user_id, username, first_seen_at, last_seen_at, blocked_at)
    VALUES (?, ?, ?, ?, NULL)
    ON CONFLICT (user_id) DO UPDATE SET
      username = excluded.username,
      last_seen_at = excluded.last_seen_at,
      blocked_at = NULL`, [String(userId), username, now, now]);
}

export async function markBlocked(db, userId, now = Date.now()) {
  await db.run('UPDATE bot_users SET blocked_at = ? WHERE user_id = ? AND blocked_at IS NULL',
    [now, String(userId)]);
}

export async function countRecipients(db) {
  const row = await db.get('SELECT COUNT(*) AS n FROM bot_users WHERE blocked_at IS NULL');
  return Number(row.n);
}

/** Keyset pagination over reachable users, so a batch is never skipped or repeated. */
export async function recipientBatch(db, { afterUserId = '', limit = 25 }) {
  const rows = await db.all(`
    SELECT user_id FROM bot_users
    WHERE blocked_at IS NULL AND user_id > ?
    ORDER BY user_id
    LIMIT ?`, [String(afterUserId), limit]);
  return rows.map((r) => r.user_id);
}
