// Board primary bots (one token per board, boards 1-5) and helper bots (up to five
// per board). Tokens are only read here, encrypted; the rest of the app sees hints and identity only.

// Polling and dedupe keys. The control bot (BOT_TOKEN) is 'control'.
export const CONTROL_KEY = 'control';
export const boardKey = (board) => `board:${board}`;
export const helperKey = (id) => `bot:${id}`;

// ---- Board primary bots -------------------------------------------------

export async function listBoards(db) {
  return db.all('SELECT board_no, label, token_hint, telegram_id, username, status FROM boards ORDER BY board_no');
}

export async function getBoard(db, board) {
  return db.get('SELECT * FROM boards WHERE board_no = ?', [board]);
}

export async function setBoardToken(db, board, { tokenEnc, tokenHint, telegramId, username = null, now = Date.now() }) {
  await db.run(`UPDATE boards SET token_enc = ?, token_hint = ?, telegram_id = ?, username = ?,
                status = 'active', updated_at = ? WHERE board_no = ?`,
  [tokenEnc, tokenHint, String(telegramId), username, now, board]);
}

export async function clearBoardToken(db, board, now = Date.now()) {
  await db.run(`UPDATE boards SET token_enc = NULL, token_hint = NULL, telegram_id = NULL, username = NULL,
                status = 'empty', updated_at = ? WHERE board_no = ?`, [now, board]);
}

export async function setBoardStatus(db, board, status, now = Date.now()) {
  await db.run('UPDATE boards SET status = ?, updated_at = ? WHERE board_no = ?', [status, now, board]);
}

/** Boards that have a token and should poll now. */
export async function listRunnableBoards(db) {
  return db.all(`SELECT board_no, label, token_enc, telegram_id, username FROM boards
                 WHERE status = 'active' AND token_enc IS NOT NULL ORDER BY board_no`);
}

// ---- Helper bots --------------------------------------------------------

export async function listHelperBots(db, board) {
  return db.all(`SELECT id, label, token_hint, telegram_id, username, status, created_at
                 FROM bots WHERE board_no = ? AND status <> 'removed' ORDER BY id`, [board]);
}

export async function countHelperBots(db, board) {
  const row = await db.get(`SELECT COUNT(*) AS n FROM bots WHERE board_no = ? AND status <> 'removed'`, [board]);
  return Number(row.n);
}

export async function getBotById(db, id) {
  return db.get('SELECT * FROM bots WHERE id = ?', [id]);
}

/** Helper bots whose tokens should be polling right now (all boards). */
export async function listRunnableBots(db) {
  return db.all(`SELECT id, board_no, label, token_enc FROM bots WHERE status = 'active' AND token_enc IS NOT NULL ORDER BY id`);
}

/**
 * A Telegram bot identity can belong to one place only. Returns what already uses
 * this bot ID, ignoring `exceptBoard` (so a board can re-set its own token).
 * @returns {Promise<null | {kind: 'control'} | {kind: 'board', board: number} | {kind: 'helper', id: number}>}
 */
export async function findTelegramOwner(db, telegramId, { exceptBoard = null, controlId = null } = {}) {
  const id = String(telegramId);
  if (controlId !== null && String(controlId) === id) return { kind: 'control' };
  const board = exceptBoard === null
    ? await db.get(`SELECT board_no FROM boards WHERE telegram_id = ? AND status = 'active'`, [id])
    : await db.get(`SELECT board_no FROM boards WHERE telegram_id = ? AND status = 'active' AND board_no <> ?`,
      [id, exceptBoard]);
  if (board) return { kind: 'board', board: Number(board.board_no) };
  const helper = await db.get(`SELECT id FROM bots WHERE telegram_id = ? AND status <> 'removed'`, [id]);
  if (helper) return { kind: 'helper', id: Number(helper.id) };
  return null;
}

export async function insertBot(db, board, { label, tokenEnc, tokenHint, telegramId, username, now = Date.now() }) {
  const row = await db.get(`INSERT INTO bots (board_no, label, token_enc, token_hint, telegram_id, username, status, created_at, updated_at)
                            VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?) RETURNING id`,
  [board, label, tokenEnc, tokenHint, String(telegramId), username ?? null, now, now]);
  return Number(row.id);
}

export async function setBotStatus(db, id, status, now = Date.now()) {
  await db.run('UPDATE bots SET status = ?, updated_at = ? WHERE id = ?', [status, now, id]);
}

/** Removes a helper bot: token blanked, row kept for history. */
export async function removeBot(db, id, now = Date.now()) {
  await db.run(`UPDATE bots SET status = 'removed', token_enc = NULL, token_hint = NULL, updated_at = ? WHERE id = ?`,
    [now, id]);
}
