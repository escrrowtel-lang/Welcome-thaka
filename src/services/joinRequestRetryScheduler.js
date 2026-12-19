// Polls for join requests whose welcome DM failed and is due a retry (see
// migrations.js version 10 and joinRequests.findDueRetries). Runs independently of
// the per-board long-polling loops; each board keeps its own bot, so retries are
// sent through whichever board's bot owns that request.

import { findDueRetries } from '../db/repositories/joinRequests.js';
import { getById as getDestinationById } from '../db/repositories/destinations.js';
import { retryJoinRequestDm } from './welcome.js';

const DEFAULT_INTERVAL_MS = 10_000;
const BATCH_LIMIT = 25;

export function createJoinRequestRetryScheduler({
  db, logger, botManager, now = Date.now, intervalMs = DEFAULT_INTERVAL_MS,
}) {
  let timer = null;
  let running = false;

  async function tick() {
    if (running) return; // a slow previous tick is still in flight; skip this one
    running = true;
    try {
      const due = await findDueRetries(db, { now: now(), limit: BATCH_LIMIT });
      for (const row of due) {
        const api = botManager.apiForBoard(row.board_no);
        if (!api) continue; // board's bot is not running right now; try again next tick
        const dest = await getDestinationById(db, row.destination_id);
        if (!dest) continue; // destination was removed since the request was recorded
        try {
          await retryJoinRequestDm({ db, api, logger, board: row.board_no, dest, now: now() }, row);
        } catch (err) {
          logger.error('join request DM retry crashed', { board: row.board_no, destination_id: dest.id, error: err?.message ?? String(err) });
        }
      }
    } catch (err) {
      logger.error('join request retry scheduler tick failed', { error: err?.message ?? String(err) });
    } finally {
      running = false;
    }
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
      if (typeof timer.unref === 'function') timer.unref();
      logger.info('join request retry scheduler started', { intervalMs });
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    /** Exposed for tests: runs one poll immediately, awaiting it. */
    tick,
  };
}
