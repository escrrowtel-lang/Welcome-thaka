export class LimitReachedError extends Error {
  constructor(max) {
    super(`Is board mein sirf ${max} active destinations allowed hain. Pehle ek hatayein.`);
    this.name = 'LimitReachedError';
  }
}

export class DuplicateDestinationError extends Error {
  constructor() {
    super('Ye chat is board mein pehle se configured hai.');
    this.name = 'DuplicateDestinationError';
  }
}

// Columns an admin may change through updateDestination. Anything else is rejected.
const EDITABLE = new Set([
  'title',
  'username',
  'enabled',
  'welcome_text',
  'welcome_image_file_id',
  'welcome_image_backup_chat_id',
  'welcome_image_backup_message_id',
  'extra_url',
  'button_label',
  'welcome_media_type',
  'button2_label',
  'button2_url',
  'share_label',
  'share_url',
]);

/** Destinations are looked up by id. Ids are unique across boards, and callers check the board. */
export async function getById(db, id) {
  return db.get('SELECT * FROM destinations WHERE id = ?', [id]);
}

export async function getActiveById(db, board, id) {
  return db.get('SELECT * FROM destinations WHERE id = ? AND board_no = ? AND archived = 0', [id, board]);
}

export async function findActiveByChatId(db, board, chatId) {
  return db.get('SELECT * FROM destinations WHERE board_no = ? AND chat_id = ? AND archived = 0', [board, String(chatId)]);
}

export async function listActive(db, board) {
  return db.all('SELECT * FROM destinations WHERE board_no = ? AND archived = 0 ORDER BY id', [board]);
}

export async function countActive(db, board) {
  const row = await db.get('SELECT COUNT(*) AS n FROM destinations WHERE board_no = ? AND archived = 0', [board]);
  return Number(row.n);
}

/** Creates a destination in one board, enforcing that board's limit and uniqueness in one transaction. */
export async function createDestination(db, board, { chatId, title, username = null, maxDestinations, now = Date.now() }) {
  return db.transaction(async (tx) => {
    if (await countActive(tx, board) >= maxDestinations) throw new LimitReachedError(maxDestinations);
    if (await findActiveByChatId(tx, board, chatId)) throw new DuplicateDestinationError();
    const row = await tx.get(`
      INSERT INTO destinations (board_no, chat_id, title, username, enabled, archived, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, 0, ?, ?) RETURNING id`,
    [board, String(chatId), title, username, now, now]);
    return getById(tx, Number(row.id));
  });
}

/** Updates whitelisted columns only. Returns the updated row. */
export async function updateDestination(db, id, fields, now = Date.now()) {
  const keys = Object.keys(fields);
  for (const key of keys) {
    if (!EDITABLE.has(key)) throw new Error(`Column not editable: ${key}`);
  }
  if (keys.length === 0) return getById(db, id);
  const assignments = keys.map((k) => `${k} = ?`).join(', ');
  const values = keys.map((k) => (k === 'enabled' ? (fields[k] ? 1 : 0) : fields[k]));
  await db.run(`UPDATE destinations SET ${assignments}, updated_at = ? WHERE id = ? AND archived = 0`,
    [...values, now, id]);
  return getById(db, id);
}

/**
 * "Removing" a destination archives it: it stops receiving join requests, frees
 * one slot in its board, and keeps its history for statistics.
 */
export async function archiveDestination(db, id, now = Date.now()) {
  await db.run('UPDATE destinations SET archived = 1, enabled = 0, updated_at = ? WHERE id = ? AND archived = 0',
    [now, id]);
  return getById(db, id);
}
