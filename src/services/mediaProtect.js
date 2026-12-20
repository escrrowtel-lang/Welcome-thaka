// Per-board option for the welcome DM's media (photo/video): Telegram's "protect content"
// (no forwarding, saving or screenshots on supported apps) plus an automatic delete one
// minute after it was sent. Off by default. Deletes are stored in the database and run
// by scheduledDeleteScheduler, so they survive a restart.

import { getSetting, setSetting } from '../db/repositories/settings.js';
import { scheduleDelete } from '../db/repositories/scheduledDeletes.js';

const KEY = 'welcome_media_protect';
export const MEDIA_DELETE_AFTER_MS = 60_000;

export async function isMediaProtectOn(db, board) {
  return (await getSetting(db, KEY, board)) === 'on';
}

export async function setMediaProtect(db, board, on) {
  await setSetting(db, KEY, on ? 'on' : 'off', board);
}

/**
 * Options to pass to sendWelcomeDm. When the option is off this is an empty object, so
 * the DM is sent exactly as before.
 */
export async function welcomeMediaOptions(db, board, chatId, { now = Date.now } = {}) {
  if (chatId == null || !(await isMediaProtectOn(db, board))) return {};
  return {
    protect: true,
    onMedia: (messageId) => scheduleDelete(db, {
      board, chatId, messageId, deleteAt: now() + MEDIA_DELETE_AFTER_MS, now: now(),
    }),
  };
}
