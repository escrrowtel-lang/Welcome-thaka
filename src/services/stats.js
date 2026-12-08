// Statistics built from join_requests, per board. Counts come from unique request
// rows, so repeated Telegram updates never inflate them.

import { statsWindows } from '../time.js';
import { countRequests } from '../db/repositories/joinRequests.js';
import { listActive } from '../db/repositories/destinations.js';

async function summarise(db, board, windows, destinationId) {
  const out = {};
  for (const [name, range] of Object.entries(windows)) {
    out[name] = await countRequests(db, board, { ...range, destinationId });
  }
  return out;
}

/**
 * @returns {{
 *   overall: Record<'today'|'yesterday'|'last7'|'lifetime', object>,
 *   destinations: Array<{id: number, title: string, enabled: boolean, stats: object}>
 * }}
 */
export async function buildStats(db, board, nowMs = Date.now()) {
  const windows = statsWindows(nowMs);
  const destinations = [];
  for (const d of await listActive(db, board)) {
    destinations.push({
      id: d.id,
      title: d.title,
      enabled: d.enabled === 1,
      stats: await summarise(db, board, windows, d.id),
    });
  }
  return {
    overall: await summarise(db, board, windows, null),
    destinations,
  };
}

export async function buildDestinationStats(db, board, destinationId, nowMs = Date.now()) {
  return summarise(db, board, statsWindows(nowMs), destinationId);
}
