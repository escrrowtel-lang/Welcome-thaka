// Broadcast recipients: users who messaged the bot directly, plus users whose
// welcome DM was actually delivered after a join request (see services/welcome.js).
// Telegram only lets the bot message someone it has an open chat with, so this
// table is the whole "can we still reach them" picture, not just /start users.

export function upsertBotUser(db, { userId, username = null, now = Date.now() }) {
  db.prepare(`
    INSERT INTO bot_users (user_id, username, first_seen_at, last_seen_at, blocked_at)
    VALUES (?, ?, ?, ?, NULL)
    ON CONFLICT (user_id) DO UPDATE SET
      username = excluded.username,
      last_seen_at = excluded.last_seen_at,
      blocked_at = NULL`)
    .run(String(userId), username, now, now);
}

export function markBlocked(db, userId, now = Date.now()) {
  db.prepare('UPDATE bot_users SET blocked_at = ? WHERE user_id = ? AND blocked_at IS NULL')
    .run(now, String(userId));
}

export function countRecipients(db) {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM bot_users WHERE blocked_at IS NULL').get().n);
}

/** Keyset pagination over reachable users, so a batch is never skipped or repeated. */
export function recipientBatch(db, { afterUserId = '', limit = 25 }) {
  return db.prepare(`
    SELECT user_id FROM bot_users
    WHERE blocked_at IS NULL AND user_id > ?
    ORDER BY user_id
    LIMIT ?`)
    .all(String(afterUserId), limit)
    .map((r) => r.user_id);
}
