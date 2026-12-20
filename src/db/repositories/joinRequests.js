// Join-request records and delivery results, per board.

/**
 * Inserts a request if it is new. Returns true when inserted, false when the same
 * (destination, user, request time) was already recorded.
 */
export async function insertJoinRequestIfNew(db, board, {
  destinationId, userId, username = null, firstName = null, lastName = null,
  userChatId = null, requestedAt, botKey = null, now = Date.now(),
}) {
  const result = await db.run(`
    INSERT INTO join_requests (board_no, destination_id, user_id, username, first_name, last_name,
                                user_chat_id, requested_at, dm_status, created_at, bot_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    ON CONFLICT (destination_id, user_id, requested_at) DO NOTHING`,
  [board, destinationId, String(userId), username, firstName, lastName,
    userChatId == null ? null : String(userChatId), requestedAt, now, botKey]);
  return result.changes === 1;
}

export async function findJoinRequest(db, { destinationId, userId, requestedAt }) {
  return db.get(`SELECT * FROM join_requests
                 WHERE destination_id = ? AND user_id = ? AND requested_at = ?`,
  [destinationId, String(userId), requestedAt]);
}

/**
 * Records the outcome of a DM attempt. Status is only 'sent' after Telegram confirmed it.
 * Pass `nextRetryAt` to schedule a retry, or leave it null to stop retrying this request.
 */
export async function setDmResult(db, id, { status, reason = null, error = null, nextRetryAt = null, now = Date.now() }) {
  await db.run(`UPDATE join_requests
                SET dm_status = ?, dm_reason = ?, dm_error = ?, dm_attempted_at = ?,
                    dm_attempts = dm_attempts + 1, next_retry_at = ?
                WHERE id = ?`, [status, reason, error, now, nextRetryAt, id]);
}

/** Stops retrying a request (its DM succeeded, or it was auto-accepted anyway). */
export async function clearRetry(db, id) {
  await db.run('UPDATE join_requests SET next_retry_at = NULL WHERE id = ?', [id]);
}

/** Marks a request as approved despite the welcome DM never being delivered. */
export async function markAutoAccepted(db, id, now = Date.now()) {
  await db.run('UPDATE join_requests SET next_retry_at = NULL, auto_accepted_at = ? WHERE id = ?', [now, id]);
}

/** Requests whose retry is due now, across every board. Processed oldest first. */
export async function findDueRetries(db, { now = Date.now(), limit = 25 } = {}) {
  return db.all(`
    SELECT jr.*, d.chat_id, d.id AS dest_id
    FROM join_requests jr
    JOIN destinations d ON d.id = jr.destination_id
    WHERE jr.next_retry_at IS NOT NULL AND jr.next_retry_at <= ?
    ORDER BY jr.next_retry_at ASC
    LIMIT ?`, [now, limit]);
}

export async function recentJoinRequests(db, board, { limit = 10, destinationId = null } = {}) {
  const destClause = destinationId == null ? '' : ' AND jr.destination_id = ?';
  const params = destinationId == null ? [board, limit] : [board, destinationId, limit];
  return db.all(`
    SELECT jr.id, jr.user_id, jr.username, jr.requested_at, jr.dm_status, jr.dm_reason,
           jr.auto_accepted_at, d.title AS destination_title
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
           SUM(CASE WHEN dm_status = 'skipped' THEN 1 ELSE 0 END) AS dm_skipped,
           SUM(CASE WHEN auto_accepted_at IS NOT NULL THEN 1 ELSE 0 END) AS auto_accepted
    FROM join_requests
    WHERE board_no = ? AND requested_at >= ? AND requested_at < ?${destClause}`, params);
  return {
    requests: Number(row.requests ?? 0),
    dmSent: Number(row.dm_sent ?? 0),
    dmFailed: Number(row.dm_failed ?? 0),
    dmSkipped: Number(row.dm_skipped ?? 0),
    autoAccepted: Number(row.auto_accepted ?? 0),
  };
}

/** Pending requests (no next retry scheduled) whose DM never got through, for a destination. */
export async function countBacklog(db, destinationId) {
  const row = await db.get(`
    SELECT COUNT(*) AS n FROM join_requests
    WHERE destination_id = ? AND auto_accepted_at IS NULL AND next_retry_at IS NULL
      AND dm_status IN ('failed', 'skipped')`, [destinationId]);
  return Number(row?.n ?? 0);
}

/** Schedules an immediate retry for a destination's existing failed/skipped backlog. */
export async function queueExistingFailedRetries(db, destinationId, { now = Date.now() } = {}) {
  const result = await db.run(`
    UPDATE join_requests SET next_retry_at = ?
    WHERE destination_id = ? AND auto_accepted_at IS NULL AND next_retry_at IS NULL
      AND dm_status IN ('failed', 'skipped')`, [now, destinationId]);
  return result.changes;
}

/**
 * Records one attempt to approve a request after its welcome DM step (delivered, or
 * correctly skipped). On success this is the same as markAutoAccepted. On failure it
 * either schedules another retry (nextRetryAt set) or gives up quietly (nextRetryAt
 * null) — the caller decides which by what it passes.
 */
export async function recordApproveAttempt(db, id, { approved, nextRetryAt = null, now = Date.now() }) {
  if (approved) {
    await db.run(`UPDATE join_requests
                  SET approve_pending = 0, next_retry_at = NULL, auto_accepted_at = ?
                  WHERE id = ?`, [now, id]);
  } else {
    await db.run(`UPDATE join_requests
                  SET approve_pending = 1, approve_attempts = approve_attempts + 1, next_retry_at = ?
                  WHERE id = ?`, [nextRetryAt, id]);
  }
}

/**
 * Requests whose welcome DM step finished (delivered, or correctly skipped because
 * there is no private chat) but were never approved and have no retry queued — the
 * gap this bug left before approve_pending existed, or one that gave up after
 * MAX_APPROVE_ATTEMPTS. Shown so an admin can choose to retry them.
 */
export async function countStuckApprovals(db, destinationId) {
  const row = await db.get(`
    SELECT COUNT(*) AS n FROM join_requests
    WHERE destination_id = ? AND auto_accepted_at IS NULL AND next_retry_at IS NULL
      AND (dm_status = 'sent' OR (dm_status = 'skipped' AND dm_reason = 'no_private_chat'))`, [destinationId]);
  return Number(row?.n ?? 0);
}

/** Schedules an immediate approve retry for a destination's stuck approvals (see countStuckApprovals). */
export async function queueStuckApprovals(db, destinationId, { now = Date.now() } = {}) {
  const result = await db.run(`
    UPDATE join_requests SET next_retry_at = ?, approve_pending = 1, approve_attempts = 0
    WHERE destination_id = ? AND auto_accepted_at IS NULL AND next_retry_at IS NULL
      AND (dm_status = 'sent' OR (dm_status = 'skipped' AND dm_reason = 'no_private_chat'))`, [now, destinationId]);
  return result.changes;
}
