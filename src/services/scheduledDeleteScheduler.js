// Deletes messages that were scheduled for deletion (see mediaProtect.js). Runs
// independently of the polling loops and goes through whichever board's bot sent the message.

import { dueDeletes, removeScheduled } from '../db/repositories/scheduledDeletes.js';
import { classifyError, DELIVERY_REASONS } from '../telegram/errors.js';

const DEFAULT_INTERVAL_MS = 5_000;
const BATCH_LIMIT = 100;

export function createScheduledDeleteScheduler({
  db, logger, botManager, now = Date.now, intervalMs = DEFAULT_INTERVAL_MS,
}) {
  let timer = null;
  let running = false;

  async function tick() {
    if (running) return;
    running = true;
    try {
      const due = await dueDeletes(db, { now: now(), limit: BATCH_LIMIT });
      for (const row of due) {
        const api = botManager.apiForBoard(row.board_no);
        if (!api) continue; // that board's bot is not running right now; try again later
        try {
          await api.call('deleteMessage', { chat_id: row.chat_id, message_id: row.message_id });
          await removeScheduled(db, row.id);
        } catch (err) {
          const c = classifyError(err);
          // Rate limits and network trouble are retried on the next tick. Anything else
          // (message already gone, user blocked the bot) will never succeed: drop it.
          if (c.reason === DELIVERY_REASONS.RATE_LIMITED || c.reason === DELIVERY_REASONS.NETWORK) break;
          await removeScheduled(db, row.id);
        }
      }
    } catch (err) {
      logger.error('scheduled delete tick failed', { error: err?.message ?? String(err) });
    } finally {
      running = false;
    }
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
      if (typeof timer.unref === 'function') timer.unref();
      logger.info('scheduled delete scheduler started', { intervalMs });
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    tick,
  };
}
