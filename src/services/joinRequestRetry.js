// Periodically retries welcome DMs that failed for a destination with
// auto_accept_on_dm_failure on, and auto-accepts the join request once
// retries run out (see retryJoinRequestDm in services/welcome.js).
//
// Retries are persisted (join_requests.next_retry_at), not scheduled with an
// in-process setTimeout, so a bot restart does not lose or duplicate them.

import { PRIMARY_KEY } from '../db/repositories/bots.js';
import { getById } from '../db/repositories/destinations.js';
import { findDueRetries, clearRetry } from '../db/repositories/joinRequests.js';
import { retryJoinRequestDm } from './welcome.js';

export const RETRY_POLL_INTERVAL_MS = 10_000;
const BATCH_LIMIT = 25;

/**
 * @param {object} opts
 * @param {object} opts.db
 * @param {object} opts.logger
 * @param {object} opts.primaryApi Telegram client for the primary bot (botKey null / 'primary').
 * @param {{apiFor(key: string): object | null}} opts.botManager Resolves helper-bot clients by key.
 * @param {() => number} [opts.now]
 * @param {number} [opts.intervalMs]
 */
export function createJoinRequestRetryScheduler({
  db, logger, primaryApi, botManager, now = Date.now, intervalMs = RETRY_POLL_INTERVAL_MS,
}) {
  let timer = null;
  let running = false;

  function apiForBotKey(botKey) {
    if (botKey == null || botKey === PRIMARY_KEY) return primaryApi;
    return botManager.apiFor(botKey);
  }

  async function tick() {
    if (running) return; // a previous tick is still finishing (e.g. slow Telegram calls)
    running = true;
    try {
      const due = findDueRetries(db, { before: now(), limit: BATCH_LIMIT });
      for (const row of due) {
        const dest = getById(db, row.destination_id);
        const api = apiForBotKey(row.bot_key);
        if (!api) {
          // The bot that received this request is not running right now
          // (removed, or its token went bad); don't retry forever.
          clearRetry(db, row.id);
          logger.warn('stopped retrying a welcome DM: its bot is not running', {
            destination_id: row.destination_id, bot_key: row.bot_key,
          });
          continue;
        }
        try {
          await retryJoinRequestDm({ db, api, logger, dest, now }, row);
        } catch (err) {
          logger.error('welcome DM retry crashed', { destination_id: row.destination_id, error: err });
        }
      }
    } finally {
      running = false;
    }
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => {
        tick().catch((err) => logger.error('welcome DM retry tick crashed', { error: err }));
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    /** Exposed for tests: runs one pass immediately. */
    tick,
  };
}
