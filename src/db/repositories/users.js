// Users who have messaged a board's bot privately (broadcast recipients), per board.

export async function upsertBotUser(db, board, { userId, username = null, now = Date.now() }) {
  await db.run(`
    INSERT INTO bot_users (board_no, user_id, username, first_seen_at, last_seen_at, blocked_at)
    VALUES (?, ?, ?, ?, ?, NULL)
    ON CONFLICT (board_no, user_id) DO UPDATE SET
      username = excluded.username,
      last_seen_at = excluded.last_seen_at,
      blocked_at = NULL`, [board, String(userId), username, now, now]);
}

export async function markBlocked(db, board, userId, now = Date.now()) {
  await db.run('UPDATE bot_users SET blocked_at = ? WHERE board_no = ? AND user_id = ? AND blocked_at IS NULL',
    [now, board, String(userId)]);
}

export async function countRecipients(db, board) {
  const row = await db.get('SELECT COUNT(*) AS n FROM bot_users WHERE board_no = ? AND blocked_at IS NULL', [board]);
  return Number(row.n);
}

/** Keyset pagination over reachable users of one board. */
export async function recipientBatch(db, board, { afterUserId = '', limit = 25 }) {
  const rows = await db.all(`
    SELECT user_id FROM bot_users
    WHERE board_no = ? AND blocked_at IS NULL AND user_id > ?
    ORDER BY user_id
    LIMIT ?`, [board, String(afterUserId), limit]);
  return rows.map((r) => r.user_id);
}
