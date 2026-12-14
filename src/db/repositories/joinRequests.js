// Join-request records and delivery results.

/**
 * Inserts a request if it is new. Returns true when a row was inserted, false
 * when the same (destination, user, request time) was already recorded.
 */
export function insertJoinRequestIfNew(db, {
  destinationId, userId, username = null, firstName = null, lastName = null,
  userChatId = null, requestedAt, botKey = null, now = Date.now(),
}) {
  const result = db.prepare(`
    INSERT INTO join_requests
      (destination_id, user_id, username, first_name, last_name, user_chat_id,
       requested_at, dm_status, created_at, bot_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    ON CONFLICT (destination_id, user_id, requested_at) DO NOTHING`)
    .run(destinationId, String(userId), username, firstName, lastName,
      userChatId == null ? null : String(userChatId), requestedAt, now, botKey);
  return Number(result.changes) === 1;
}

export function findJoinRequest(db, { destinationId, userId, requestedAt }) {
  return db.prepare(`SELECT * FROM join_requests
                     WHERE destination_id = ? AND user_id = ? AND requested_at = ?`)
    .get(destinationId, String(userId), requestedAt) ?? null;
}

/**
 * Records the outcome of a DM attempt. Status is only 'sent' after Telegram
 * confirmed it. Pass `nextRetryAt` (ms epoch) to queue a retry, or `null` to
 * clear any pending retry (delivered, gave up, or destination stopped retrying).
 */
export function setDmResult(db, id, { status, reason = null, error = null, dmAttempts = null, nextRetryAt = null, now = Date.now() }) {
  if (dmAttempts == null) {
    db.prepare(`UPDATE join_requests
                SET dm_status = ?, dm_reason = ?, dm_error = ?, dm_attempted_at = ?, next_retry_at = ?
                WHERE id = ?`)
      .run(status, reason, error, now, nextRetryAt, id);
  } else {
    db.prepare(`UPDATE join_requests
                SET dm_status = ?, dm_reason = ?, dm_error = ?, dm_attempted_at = ?, dm_attempts = ?, next_retry_at = ?
                WHERE id = ?`)
      .run(status, reason, error, now, dmAttempts, nextRetryAt, id);
  }
}

/** Marks a request approved automatically because its DM could not be delivered. */
export function markAutoAccepted(db, id, { now = Date.now() } = {}) {
  db.prepare(`UPDATE join_requests SET auto_accepted_at = ?, next_retry_at = NULL WHERE id = ?`)
    .run(now, id);
}

/** Stops retrying a row without approving it (e.g. the destination or bot is gone). */
export function clearRetry(db, id) {
  db.prepare(`UPDATE join_requests SET next_retry_at = NULL WHERE id = ?`).run(id);
}

/** Failed DMs whose retry is due, oldest first. */
export function findDueRetries(db, { before = Date.now(), limit = 25 } = {}) {
  return db.prepare(`
    SELECT * FROM join_requests
    WHERE dm_status = 'failed' AND next_retry_at IS NOT NULL AND next_retry_at <= ?
    ORDER BY next_retry_at ASC
    LIMIT ?`)
    .all(before, limit);
}

export function recentJoinRequests(db, { limit = 10, destinationId = null } = {}) {
  const where = destinationId == null ? '' : 'WHERE jr.destination_id = ?';
  const params = destinationId == null ? [limit] : [destinationId, limit];
  return db.prepare(`
    SELECT jr.id, jr.user_id, jr.username, jr.requested_at, jr.dm_status, jr.dm_reason, jr.auto_accepted_at,
           d.title AS destination_title
    FROM join_requests jr
    JOIN destinations d ON d.id = jr.destination_id
    ${where}
    ORDER BY jr.requested_at DESC, jr.id DESC
    LIMIT ?`)
    .all(...params);
}

/** Aggregate counts for [from, to). Pass destinationId = null for all destinations. */
export function countRequests(db, { from, to, destinationId = null }) {
  const destClause = destinationId == null ? '' : ' AND destination_id = ?';
  const params = destinationId == null ? [from, to] : [from, to, destinationId];
  const row = db.prepare(`
    SELECT COUNT(*) AS requests,
           SUM(CASE WHEN dm_status = 'sent' THEN 1 ELSE 0 END) AS dm_sent,
           SUM(CASE WHEN dm_status = 'failed' THEN 1 ELSE 0 END) AS dm_failed,
           SUM(CASE WHEN dm_status = 'skipped' THEN 1 ELSE 0 END) AS dm_skipped,
           SUM(CASE WHEN auto_accepted_at IS NOT NULL THEN 1 ELSE 0 END) AS auto_accepted
    FROM join_requests
    WHERE requested_at >= ? AND requested_at < ?${destClause}`)
    .get(...params);
  return {
    requests: Number(row.requests ?? 0),
    dmSent: Number(row.dm_sent ?? 0),
    dmFailed: Number(row.dm_failed ?? 0),
    dmSkipped: Number(row.dm_skipped ?? 0),
    autoAccepted: Number(row.auto_accepted ?? 0),
  };
}
