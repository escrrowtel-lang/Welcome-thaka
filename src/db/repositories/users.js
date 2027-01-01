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

/**
 * One-off reconciliation: adds every user whose welcome DM was ever delivered
 * (dm_status = 'sent' in join_requests) but who is still missing from bot_users —
 * i.e. everyone who only ever came through a join request, from before the
 * join-request-upserts-bot_users fix existed. Never touches a user already in
 * bot_users (so an existing blocked_at is never reset by this). Returns the
 * number of rows actually inserted.
 */
export async function backfillFromJoinRequests(db, board) {
  const { changes } = await db.run(`
    INSERT INTO bot_users (board_no, user_id, username, first_seen_at, last_seen_at, blocked_at)
    SELECT
      jr.board_no,
      jr.user_id,
      (SELECT jr2.username FROM join_requests jr2
       WHERE jr2.board_no = jr.board_no AND jr2.user_id = jr.user_id AND jr2.dm_status = 'sent'
       ORDER BY jr2.dm_attempted_at DESC LIMIT 1) AS username,
      MIN(jr.dm_attempted_at),
      MAX(jr.dm_attempted_at),
      NULL
    FROM join_requests jr
    WHERE jr.dm_status = 'sent' AND jr.board_no = ?
    GROUP BY jr.board_no, jr.user_id
    ON CONFLICT (board_no, user_id) DO NOTHING`, [board]);
  return Number(changes ?? 0);
}
