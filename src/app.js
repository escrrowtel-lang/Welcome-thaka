// Assembles the application from its parts. Keeping this separate from the
// process entry point lets tests run the full update pipeline without polling.

import { createAdminState } from './bot/admin/state.js';
import { createAdminHandlers } from './bot/admin/handlers.js';
import { createRouter } from './bot/router.js';
import { BroadcastRunner } from './services/broadcast.js';
import { hasProcessedUpdate, markUpdateProcessed } from './db/repositories/updates.js';

export function createApp({ config, db, api, logger, botInfo, now = Date.now, sleep }) {
  const adminState = createAdminState(now);
  const runner = new BroadcastRunner({
    db, api, logger, perSecond: config.broadcastPerSecond, now, ...(sleep ? { sleep } : {}),
  });
  const admin = createAdminHandlers({ db, api, logger, config, runner, adminState, botInfo, now });
  const route = createRouter({ db, api, logger, admin, now });

  /**
   * Handles one update at most once. The update is marked processed only after
   * routing completes, so a crash mid-update leads to a retry, not silent loss.
   */
  async function handleUpdate(update) {
    if (hasProcessedUpdate(db, update.update_id)) return { outcome: 'duplicate_update' };
    const result = await route(update);
    markUpdateProcessed(db, update.update_id, now());
    return result;
  }

  return { handleUpdate, runner, adminState, admin };
}
