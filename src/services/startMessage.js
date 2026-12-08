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

/** Returns the custom start text, or null when the default is in use. */
export async function getStartMessage(db) {
  return getSetting(db, KEY);
}

export async function setStartMessage(db, text) {
  await setSetting(db, KEY, text);
}

export async function resetStartMessage(db) {
  await deleteSetting(db, KEY);
}

/** Renders the start message for a specific Telegram user. */
export async function renderStartMessage(db, user) {
  const template = (await getStartMessage(db)) ?? DEFAULT_START_TEXT;
  return renderTemplate(template, buildTemplateVars({ user, chat: null })).slice(0, 4096);
}
