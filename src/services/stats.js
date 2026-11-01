// Statistics built from join_requests. Counts come from unique request rows,
// so repeated Telegram updates never inflate them.

import { statsWindows } from '../time.js';
import { countRequests } from '../db/repositories/joinRequests.js';
import { listActive } from '../db/repositories/destinations.js';

function summarise(db, windows, destinationId) {
  const out = {};
  for (const [name, range] of Object.entries(windows)) {
    out[name] = countRequests(db, { ...range, destinationId });
  }
  return out;
}

/**
 * @returns {{
 *   overall: Record<'today'|'yesterday'|'last7'|'lifetime', object>,
 *   destinations: Array<{id: number, title: string, enabled: boolean, stats: object}>
 * }}
 */
export function buildStats(db, nowMs = Date.now()) {
  const windows = statsWindows(nowMs);
  return {
    overall: summarise(db, windows, null),
    destinations: listActive(db).map((d) => ({
      id: d.id,
      title: d.title,
      enabled: d.enabled === 1,
      stats: summarise(db, windows, d.id),
    })),
  };
}

export function buildDestinationStats(db, destinationId, nowMs = Date.now()) {
  return summarise(db, statsWindows(nowMs), destinationId);
}
