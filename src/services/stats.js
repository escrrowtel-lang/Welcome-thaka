// Statistics built from join_requests. Counts come from unique request rows,
// so repeated Telegram updates never inflate them.

import { statsWindows } from '../time.js';
import { countRequests } from '../db/repositories/joinRequests.js';
import { listActive } from '../db/repositories/destinations.js';

async function summarise(db, windows, destinationId) {
  const out = {};
  for (const [name, range] of Object.entries(windows)) {
    out[name] = await countRequests(db, { ...range, destinationId });
  }
  return out;
}

/**
 * @returns {{
 *   overall: Record<'today'|'yesterday'|'last7'|'lifetime', object>,
 *   destinations: Array<{id: number, title: string, enabled: boolean, stats: object}>
 * }}
 */
export async function buildStats(db, nowMs = Date.now()) {
  const windows = statsWindows(nowMs);
  const destinations = [];
  for (const d of await listActive(db)) {
    destinations.push({
      id: d.id,
      title: d.title,
      enabled: d.enabled === 1,
      stats: await summarise(db, windows, d.id),
    });
  }
  return {
    overall: await summarise(db, windows, null),
    destinations,
  };
}

export async function buildDestinationStats(db, destinationId, nowMs = Date.now()) {
  return summarise(db, statsWindows(nowMs), destinationId);
}
