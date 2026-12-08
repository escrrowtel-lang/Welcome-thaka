// Join-request records and delivery results, per board.

/**
 * Inserts a request if it is new. Returns true when inserted, false when the same
 * (destination, user, request time) was already recorded.
 */
export async function insertJoinRequestIfNew(db, board, { destinationId, userId, username = null, requestedAt, botKey = null, now = Date.now() }) {
  const result = await db.run(`
    INSERT INTO join_requests (board_no, destination_id, user_id, username, requested_at, dm_status, created_at, bot_key)
    VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
    ON CONFLICT (destination_id, user_id, requested_at) DO NOTHING`,
  [board, destinationId, String(userId), username, requestedAt, now, botKey]);
  return result.changes === 1;
}

export async function findJoinRequest(db, { destinationId, userId, requestedAt }) {
  return db.get(`SELECT * FROM join_requests
                 WHERE destination_id = ? AND user_id = ? AND requested_at = ?`,
  [destinationId, String(userId), requestedAt]);
}

/** Records the outcome of a DM attempt. Status is only 'sent' after Telegram confirmed it. */
export async function setDmResult(db, id, { status, reason = null, error = null, now = Date.now() }) {
  await db.run(`UPDATE join_requests
                SET dm_status = ?, dm_reason = ?, dm_error = ?, dm_attempted_at = ?
                WHERE id = ?`, [status, reason, error, now, id]);
}

export async function recentJoinRequests(db, board, { limit = 10, destinationId = null } = {}) {
  const destClause = destinationId == null ? '' : ' AND jr.destination_id = ?';
  const params = destinationId == null ? [board, limit] : [board, destinationId, limit];
  return db.all(`
    SELECT jr.id, jr.user_id, jr.username, jr.requested_at, jr.dm_status, jr.dm_reason,
           d.title AS destination_title
    FROM join_requests jr
    JOIN destinations d ON d.id = jr.destination_id
    WHERE jr.board_no = ?${destClause}
    ORDER BY jr.requested_at DESC, jr.id DESC
    LIMIT ?`, params);
}

/** Aggregate counts for [from, to) in one board. destinationId null = whole board. */
export async function countRequests(db, board, { from, to, destinationId = null }) {
  const destClause = destinationId == null ? '' : ' AND destination_id = ?';
  const params = destinationId == null ? [board, from, to] : [board, from, to, destinationId];
  const row = await db.get(`
    SELECT COUNT(*) AS requests,
           SUM(CASE WHEN dm_status = 'sent' THEN 1 ELSE 0 END) AS dm_sent,
           SUM(CASE WHEN dm_status = 'failed' THEN 1 ELSE 0 END) AS dm_failed,
           SUM(CASE WHEN dm_status = 'skipped' THEN 1 ELSE 0 END) AS dm_skipped
    FROM join_requests
    WHERE board_no = ? AND requested_at >= ? AND requested_at < ?${destClause}`, params);
  return {
    requests: Number(row.requests ?? 0),
    dmSent: Number(row.dm_sent ?? 0),
    dmFailed: Number(row.dm_failed ?? 0),
    dmSkipped: Number(row.dm_skipped ?? 0),
  };
}
