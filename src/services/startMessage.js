// The message non-admin users receive when they send /start to the bot.
// Admins can edit it from the panel. It is stored in the settings table and
// rendered per user with the same placeholders as welcome messages.

import { getSetting, setSetting, deleteSetting } from '../db/repositories/settings.js';
import { renderTemplate, buildTemplateVars } from './welcome.js';

const KEY = 'start_message';

export const DEFAULT_START_TEXT = [
  'Hello {first_name}.',
  '',
  'This bot sends a welcome message when you request to join a group or channel it manages.',
  'It does not approve or decline requests. Administrators handle those in Telegram.',
].join('\n');

// Each board has its own start message (settings row with board_no = board).

/** Returns the custom start text, or null when the default is in use. */
export async function getStartMessage(db, board) {
  return getSetting(db, KEY, board);
}

export async function setStartMessage(db, board, text) {
  await setSetting(db, KEY, text, board);
}

export async function resetStartMessage(db, board) {
  await deleteSetting(db, KEY, board);
}

/** Renders the start message of one board for a specific Telegram user. */
export async function renderStartMessage(db, board, user) {
  const template = (await getStartMessage(db, board)) ?? DEFAULT_START_TEXT;
  return renderTemplate(template, buildTemplateVars({ user, chat: null })).slice(0, 4096);
}
