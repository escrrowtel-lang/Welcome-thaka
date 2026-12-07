// Helper bots. Tokens are only ever read here, decrypted, by the bot manager.
// Every other part of the app sees hints and public identity fields only.

export const PRIMARY_KEY = 'primary';

export function botKey(id) {
  return `bot:${id}`;
}

export function listHelperBots(db) {
  return db.prepare(`SELECT id, label, token_hint, telegram_id, username, status, created_at
                     FROM bots WHERE status <> 'removed' ORDER BY id`).all();
}

export function countHelperBots(db) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM bots WHERE status <> 'removed'`).get().n);
}

export function getBotById(db, id) {
  return db.prepare('SELECT * FROM bots WHERE id = ?').get(id) ?? null;
}

/** Bots whose tokens should be polling right now. */
export function listRunnableBots(db) {
  return db.prepare(`SELECT id, label, token_enc FROM bots WHERE status = 'active' AND token_enc IS NOT NULL ORDER BY id`).all();
}

export function findByTelegramId(db, telegramId) {
  return db.prepare(`SELECT id FROM bots WHERE telegram_id = ? AND status <> 'removed'`).get(String(telegramId)) ?? null;
}

export function insertBot(db, { label, tokenEnc, tokenHint, telegramId, username, now = Date.now() }) {
  const result = db.prepare(`INSERT INTO bots (label, token_enc, token_hint, telegram_id, username, status, created_at, updated_at)
                             VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`)
    .run(label, tokenEnc, tokenHint, String(telegramId), username ?? null, now, now);
  return Number(result.lastInsertRowid);
}

export function setBotStatus(db, id, status, now = Date.now()) {
  db.prepare('UPDATE bots SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id);
}

/** Removes a bot: its token is blanked, the row is kept for history. */
export function removeBot(db, id, now = Date.now()) {
  db.prepare(`UPDATE bots SET status = 'removed', token_enc = NULL, token_hint = NULL, updated_at = ? WHERE id = ?`)
    .run(now, id);
}
