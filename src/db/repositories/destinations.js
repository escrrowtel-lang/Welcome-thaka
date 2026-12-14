import { transaction } from '../database.js';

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
  'auto_accept_on_dm_failure',
]);

export function getById(db, id) {
  return db.prepare('SELECT * FROM destinations WHERE id = ?').get(id) ?? null;
}

export function getActiveById(db, id) {
  return db.prepare('SELECT * FROM destinations WHERE id = ? AND archived = 0').get(id) ?? null;
}

export function findActiveByChatId(db, chatId) {
  return db.prepare('SELECT * FROM destinations WHERE chat_id = ? AND archived = 0').get(String(chatId)) ?? null;
}

export function listActive(db) {
  return db.prepare('SELECT * FROM destinations WHERE archived = 0 ORDER BY id').all();
}

export function countActive(db) {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM destinations WHERE archived = 0').get().n);
}

/**
 * Creates a destination, enforcing the active-destination limit and uniqueness
 * inside one transaction.
 */
export function createDestination(db, { chatId, title, username = null, maxDestinations, now = Date.now() }) {
  return transaction(db, () => {
    if (countActive(db) >= maxDestinations) throw new LimitReachedError(maxDestinations);
    if (findActiveByChatId(db, chatId)) throw new DuplicateDestinationError();
    const result = db.prepare(`
      INSERT INTO destinations (chat_id, title, username, enabled, archived, created_at, updated_at)
      VALUES (?, ?, ?, 1, 0, ?, ?)`)
      .run(String(chatId), title, username, now, now);
    return getById(db, Number(result.lastInsertRowid));
  });
}

/** Updates whitelisted columns only. Returns the updated row. */
export function updateDestination(db, id, fields, now = Date.now()) {
  const keys = Object.keys(fields);
  for (const key of keys) {
    if (!EDITABLE.has(key)) throw new Error(`Column not editable: ${key}`);
  }
  if (keys.length === 0) return getById(db, id);
  const assignments = keys.map((k) => `${k} = ?`).join(', ');
  const values = keys.map((k) => (k === 'enabled' || k === 'auto_accept_on_dm_failure' ? (fields[k] ? 1 : 0) : fields[k]));
  db.prepare(`UPDATE destinations SET ${assignments}, updated_at = ? WHERE id = ? AND archived = 0`)
    .run(...values, now, id);
  return getById(db, id);
}

/**
 * "Removing" a destination archives it: it stops receiving join requests, frees
 * one of the five slots, and keeps its history for statistics.
 */
export function archiveDestination(db, id, now = Date.now()) {
  db.prepare('UPDATE destinations SET archived = 1, enabled = 0, updated_at = ? WHERE id = ? AND archived = 0')
    .run(now, id);
  return getById(db, id);
}
