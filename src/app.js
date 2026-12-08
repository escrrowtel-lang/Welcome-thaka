// Assembles the application from its parts. Keeping this separate from the
// process entry point lets tests run the full update pipeline without polling.

import { createAdminState } from './bot/admin/state.js';
import { createAdminHandlers } from './bot/admin/handlers.js';
import { createAdminGate } from './bot/admin/access.js';
import { createAdminAuth } from './bot/adminAuth.js';
import { createRouter } from './bot/router.js';
import { BroadcastRunner } from './services/broadcast.js';
import { createBotManager } from './services/botManager.js';
import { hasProcessedUpdate, markUpdateProcessed } from './db/repositories/updates.js';
import { PRIMARY_KEY } from './db/repositories/bots.js';

export function createApp({ config, db, api, logger, botInfo, now = Date.now, sleep, onBotStatus = () => {} }) {
  const adminState = createAdminState(now);
  const auth = createAdminAuth({ now });
  const runner = new BroadcastRunner({
    db, api, logger, perSecond: config.broadcastPerSecond, now, ...(sleep ? { sleep } : {}),
  });
  const inner = createAdminHandlers({ db, api, logger, config, runner, adminState, botInfo, now });
  const botManager = createBotManager({
    db, config, logger, now,
    baseUrl: config.telegramApiBase,
    primaryTelegramId: botInfo.id,
    onStatusChange: onBotStatus,
  });
  const admin = createAdminGate({
    db, api, logger, config, auth, adminState, botManager, inner, now,
  });
  const route = createRouter({ db, api, logger, admin, now });

  /**
   * Handles one update from the primary bot at most once. The update is marked
   * processed only after routing completes, so a crash mid-update leads to a
   * retry, not silent loss.
   */
  async function handleUpdate(update) {
    if (await hasProcessedUpdate(db, PRIMARY_KEY, update.update_id)) return { outcome: 'duplicate_update' };
    const result = await route(update);
    await markUpdateProcessed(db, PRIMARY_KEY, update.update_id, now());
    return result;
  }

  return { handleUpdate, runner, adminState, auth, admin, botManager };
}
