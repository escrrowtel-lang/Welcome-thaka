// Broadcast records, per board. State transitions are conditional UPDATEs so a
// duplicate "Confirm" cannot start the same broadcast twice.

export async function createBroadcastDraft(db, board, { adminId, kind, text = null, photoFileId = null, now = Date.now() }) {
  const row = await db.get(`
    INSERT INTO broadcasts (board_no, admin_id, kind, text, photo_file_id, status, created_at)
    VALUES (?, ?, ?, ?, ?, 'draft', ?) RETURNING id`, [board, String(adminId), kind, text, photoFileId, now]);
  return getBroadcast(db, Number(row.id));
}

export async function getBroadcast(db, id) {
  return db.get('SELECT * FROM broadcasts WHERE id = ?', [id]);
}

/** Moves draft -> sending. Returns true only for the first caller. */
export async function claimForSending(db, id, { total, now = Date.now() }) {
  const result = await db.run(`
    UPDATE broadcasts SET status = 'sending', total = ?, started_at = ?
    WHERE id = ? AND status = 'draft'`, [total, now, id]);
  return result.changes === 1;
}

export async function updateBroadcastProgress(db, id, { sent, failed }) {
  await db.run('UPDATE broadcasts SET sent = ?, failed = ? WHERE id = ?', [sent, failed, id]);
}

export async function finishBroadcast(db, id, { status, sent, failed, now = Date.now() }) {
  await db.run(`
    UPDATE broadcasts SET status = ?, sent = ?, failed = ?, finished_at = ?
    WHERE id = ? AND status = 'sending'`, [status, sent, failed, now, id]);
}

export async function cancelDraft(db, id, now = Date.now()) {
  const result = await db.run(`
    UPDATE broadcasts SET status = 'cancelled', finished_at = ?
    WHERE id = ? AND status = 'draft'`, [now, id]);
  return result.changes === 1;
}

/** On startup, any broadcast left in 'sending' was interrupted by a restart. */
export async function markInterruptedBroadcasts(db, now = Date.now()) {
  const result = await db.run(`
    UPDATE broadcasts SET status = 'interrupted', finished_at = ?
    WHERE status = 'sending'`, [now]);
  return result.changes;
}
