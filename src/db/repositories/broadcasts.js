// Broadcast records. State transitions are conditional UPDATEs so a duplicate
// "Confirm" callback cannot start the same broadcast twice.

export function createBroadcastDraft(db, { adminId, kind, text = null, photoFileId = null, now = Date.now() }) {
  const result = db.prepare(`
    INSERT INTO broadcasts (admin_id, kind, text, photo_file_id, status, created_at)
    VALUES (?, ?, ?, ?, 'draft', ?)`)
    .run(String(adminId), kind, text, photoFileId, now);
  return getBroadcast(db, Number(result.lastInsertRowid));
}

export function getBroadcast(db, id) {
  return db.prepare('SELECT * FROM broadcasts WHERE id = ?').get(id) ?? null;
}

/** Moves draft -> sending. Returns true only for the first caller. */
export function claimForSending(db, id, { total, now = Date.now() }) {
  const result = db.prepare(`
    UPDATE broadcasts SET status = 'sending', total = ?, started_at = ?
    WHERE id = ? AND status = 'draft'`)
    .run(total, now, id);
  return Number(result.changes) === 1;
}

export function updateBroadcastProgress(db, id, { sent, failed }) {
  db.prepare('UPDATE broadcasts SET sent = ?, failed = ? WHERE id = ?').run(sent, failed, id);
}

export function finishBroadcast(db, id, { status, sent, failed, now = Date.now() }) {
  db.prepare(`
    UPDATE broadcasts SET status = ?, sent = ?, failed = ?, finished_at = ?
    WHERE id = ? AND status = 'sending'`)
    .run(status, sent, failed, now, id);
}

export function cancelDraft(db, id, now = Date.now()) {
  const result = db.prepare(`
    UPDATE broadcasts SET status = 'cancelled', finished_at = ?
    WHERE id = ? AND status = 'draft'`)
    .run(now, id);
  return Number(result.changes) === 1;
}

/** On startup, any broadcast left in 'sending' was interrupted by a restart. */
export function markInterruptedBroadcasts(db, now = Date.now()) {
  const result = db.prepare(`
    UPDATE broadcasts SET status = 'interrupted', finished_at = ?
    WHERE status = 'sending'`)
    .run(now);
  return Number(result.changes);
}
