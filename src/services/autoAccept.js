// Auto-accept per board: right after the welcome DM has been delivered, the join request
// is approved. Off by default. Turned on and off from the board's admin panel.

import { getSetting, setSetting } from '../db/repositories/settings.js';

const KEY = 'auto_accept';

export async function isAutoAcceptOn(db, board) {
  return (await getSetting(db, KEY, board)) === 'on';
}

export async function setAutoAccept(db, board, on) {
  await setSetting(db, KEY, on ? 'on' : 'off', board);
}
