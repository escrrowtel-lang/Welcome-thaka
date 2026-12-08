// The backup channel is one global setting for all boards. It can come from the
// environment (BACKUP_CHANNEL_ID) or be changed from the owner panel, which wins.
// Board bots copy welcome images there, so every board bot must be an admin of it.

import { getSetting, setSetting, deleteSetting } from '../db/repositories/settings.js';

const KEY = 'backup_channel_id';

export async function getBackupChannel(db, config) {
  const stored = await getSetting(db, KEY);
  if (stored !== null) return stored === '' ? null : stored;
  return config.backupChannelId ?? null;
}

/** Stores a chat ID or @username. Pass null to turn the stored value off (the environment value applies again). */
export async function setBackupChannel(db, value) {
  if (value === null) await deleteSetting(db, KEY);
  else await setSetting(db, KEY, value);
}

export function parseBackupChannel(raw) {
  const v = String(raw ?? '').trim();
  if (/^-?\d{5,20}$/.test(v) || /^@[A-Za-z][A-Za-z0-9_]{4,}$/.test(v)) return v;
  return undefined;
}
