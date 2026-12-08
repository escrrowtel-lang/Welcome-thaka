// Extra administrators added from the panel. The owner (ADMIN_ID from the
// environment) can always use the panel and is the only one who can add or
// remove other admins. Stored as a JSON list in the settings table.

import { getSetting, setSetting } from '../db/repositories/settings.js';

const KEY = 'extra_admins';
export const MAX_EXTRA_ADMINS = 10;

export async function listExtraAdmins(db) {
  try {
    const parsed = JSON.parse((await getSetting(db, KEY)) ?? '[]');
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

async function save(db, ids) {
  await setSetting(db, KEY, JSON.stringify([...new Set(ids)]));
}

export class AdminError extends Error {
  constructor(message) { super(message); this.name = 'AdminError'; }
}

export async function addExtraAdmin(db, { ownerId, userId }) {
  const id = String(userId);
  if (!/^\d{1,15}$/.test(id) || Number(id) <= 0) throw new AdminError('Telegram user ID sirf numbers mein honi chahiye.');
  if (id === String(ownerId)) throw new AdminError('Ye aap hi owner hain.');
  const current = await listExtraAdmins(db);
  if (current.includes(id)) throw new AdminError('Ye user pehle se admin hai.');
  if (current.length >= MAX_EXTRA_ADMINS) throw new AdminError(`Maximum ${MAX_EXTRA_ADMINS} extra admins allowed hain.`);
  await save(db, [...current, id]);
  return id;
}

export async function removeExtraAdmin(db, userId) {
  const id = String(userId);
  const current = await listExtraAdmins(db);
  if (!current.includes(id)) return false;
  await save(db, current.filter((x) => x !== id));
  return true;
}

export async function isAnyAdmin(db, ownerId, userId) {
  if (userId === undefined || userId === null) return false;
  const id = String(userId);
  return id === String(ownerId) || (await listExtraAdmins(db)).includes(id);
}
