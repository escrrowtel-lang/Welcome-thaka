// Auto-accept per board: after the welcome DM has been delivered, the join request is
// approved after a short delay, so the user has time to read the message first.
// Off by default. Turned on and off from the board's admin panel.

import { getSetting, setSetting } from '../db/repositories/settings.js';

export const AUTO_ACCEPT_DELAY_MS = 10_000;
const KEY = 'auto_accept';

export async function isAutoAcceptOn(db, board) {
  return (await getSetting(db, KEY, board)) === 'on';
}

export async function setAutoAccept(db, board, on) {
  await setSetting(db, KEY, on ? 'on' : 'off', board);
}
