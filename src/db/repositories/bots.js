// Helper bots. Tokens are only ever read here, decrypted, by the bot manager.
// Every other part of the app sees hints and public identity fields only.

export const PRIMARY_KEY = 'primary';

export function botKey(id) {
  return `bot:${id}`;
}

export async function listHelperBots(db) {
  return db.all(`SELECT id, label, token_hint, telegram_id, username, status, created_at
                 FROM bots WHERE status <> 'removed' ORDER BY id`);
}

export async function countHelperBots(db) {
  const row = await db.get(`SELECT COUNT(*) AS n FROM bots WHERE status <> 'removed'`);
  return Number(row.n);
}

export async function getBotById(db, id) {
  return db.get('SELECT * FROM bots WHERE id = ?', [id]);
}

/** Bots whose tokens should be polling right now. */
export async function listRunnableBots(db) {
  return db.all(`SELECT id, label, token_enc FROM bots WHERE status = 'active' AND token_enc IS NOT NULL ORDER BY id`);
}

export async function findByTelegramId(db, telegramId) {
  return db.get(`SELECT id FROM bots WHERE telegram_id = ? AND status <> 'removed'`, [String(telegramId)]);
}

export async function insertBot(db, { label, tokenEnc, tokenHint, telegramId, username, now = Date.now() }) {
  const row = await db.get(`INSERT INTO bots (label, token_enc, token_hint, telegram_id, username, status, created_at, updated_at)
                            VALUES (?, ?, ?, ?, ?, 'active', ?, ?) RETURNING id`,
  [label, tokenEnc, tokenHint, String(telegramId), username ?? null, now, now]);
  return Number(row.id);
}

export async function setBotStatus(db, id, status, now = Date.now()) {
  await db.run('UPDATE bots SET status = ?, updated_at = ? WHERE id = ?', [status, now, id]);
}

/** Removes a bot: its token is blanked, the row is kept for history. */
export async function removeBot(db, id, now = Date.now()) {
  await db.run(`UPDATE bots SET status = 'removed', token_enc = NULL, token_hint = NULL, updated_at = ? WHERE id = ?`,
    [now, id]);
}
