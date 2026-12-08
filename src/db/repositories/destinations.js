export class LimitReachedError extends Error {
  constructor(max) {
    super(`Only ${max} active destinations are allowed. Remove one before adding another.`);
    this.name = 'LimitReachedError';
  }
}

export class DuplicateDestinationError extends Error {
  constructor() {
    super('This chat is already configured.');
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
]);

export async function getById(db, id) {
  return db.get('SELECT * FROM destinations WHERE id = ?', [id]);
}

export async function getActiveById(db, id) {
  return db.get('SELECT * FROM destinations WHERE id = ? AND archived = 0', [id]);
}

export async function findActiveByChatId(db, chatId) {
  return db.get('SELECT * FROM destinations WHERE chat_id = ? AND archived = 0', [String(chatId)]);
}

export async function listActive(db) {
  return db.all('SELECT * FROM destinations WHERE archived = 0 ORDER BY id');
}

export async function countActive(db) {
  const row = await db.get('SELECT COUNT(*) AS n FROM destinations WHERE archived = 0');
  return Number(row.n);
}

/**
 * Creates a destination, enforcing the active-destination limit and uniqueness
 * inside one transaction.
 */
export async function createDestination(db, { chatId, title, username = null, maxDestinations, now = Date.now() }) {
  return db.transaction(async (tx) => {
    if (await countActive(tx) >= maxDestinations) throw new LimitReachedError(maxDestinations);
    if (await findActiveByChatId(tx, chatId)) throw new DuplicateDestinationError();
    const row = await tx.get(`
      INSERT INTO destinations (chat_id, title, username, enabled, archived, created_at, updated_at)
      VALUES (?, ?, ?, 1, 0, ?, ?) RETURNING id`, [String(chatId), title, username, now, now]);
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
 * one of the five slots, and keeps its history for statistics.
 */
export async function archiveDestination(db, id, now = Date.now()) {
  await db.run('UPDATE destinations SET archived = 1, enabled = 0, updated_at = ? WHERE id = ? AND archived = 0',
    [now, id]);
  return getById(db, id);
}
