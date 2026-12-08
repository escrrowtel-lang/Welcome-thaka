// Assembles the application from its parts. Keeping this separate from the
// process entry point lets tests run the full update pipeline without polling.
//
// One control bot (BOT_TOKEN) runs the owner panel. Each board (1-5) has its own
// bot, created from the board's token, with its own panel, data and broadcasts.

import { createAdminState } from './bot/admin/state.js';
import { createAdminHandlers } from './bot/admin/handlers.js';
import { createControlHandlers } from './bot/admin/controlPanel.js';
import { createAdminGate } from './bot/admin/access.js';
import { createAdminAuth } from './bot/adminAuth.js';
import { createBoardRouter, createControlRouter } from './bot/router.js';
import { processOnce } from './bot/dedupe.js';
import { BroadcastRunner } from './services/broadcast.js';
import { createBotManager } from './services/botManager.js';
import { boardKey, CONTROL_KEY } from './db/repositories/bots.js';
import { isAnyAdmin } from './services/admins.js';

export function createApp({ config, db, api, logger, botInfo, now = Date.now, sleep, onBotStatus = () => {}, clientFactory = null }) {
  const auth = createAdminAuth({ now }); // one password session per admin, shared by all bots
  const runners = new Map(); // board -> BroadcastRunner for the board's current bot

  // ---- Board bots -------------------------------------------------------

  function buildBoardHandler(board, boardApi, identity) {
    const runner = new BroadcastRunner({
      db, board, api: boardApi, logger, perSecond: config.broadcastPerSecond, now, ...(sleep ? { sleep } : {}),
    });
    runners.set(board, runner);
    const adminState = createAdminState(now);
    const inner = createAdminHandlers({
      db, board, api: boardApi, logger, config, runner, adminState, botInfo: identity, now,
    });
    const gate = createAdminGate({
      db, api: boardApi, logger, config, auth, adminState, botManager, inner, board, now,
    });
    const route = createBoardRouter({ db, api: boardApi, logger, board, admin: gate, now });
    const key = boardKey(board);
    return (update) => processOnce(db, key, update, route, now);
  }

  const botManager = createBotManager({
    db, config, logger, now,
    baseUrl: config.telegramApiBase,
    controlTelegramId: botInfo.id,
    buildBoardHandler,
    onStatusChange: onBotStatus,
    clientFactory,
  });

  // ---- Control bot ------------------------------------------------------

  const controlAdminState = createAdminState(now);
  const controlInner = createControlHandlers({
    db, api, logger, config, botManager, adminState: controlAdminState, now,
  });
  const controlGate = createAdminGate({
    db, api, logger, config, auth, adminState: controlAdminState, botManager, inner: controlInner, board: null, now,
  });
  const controlRoute = createControlRouter({ api, logger, admin: controlGate });

  /** Handles one update from the control bot at most once. */
  function handleControlUpdate(update) {
    return processOnce(db, CONTROL_KEY, update, controlRoute, now);
  }

  // Board handlers built for tests and single-bot runs. Production builds each board's
  // handler from botManager with that board's own API client.
  const testHandlers = new Map();
  function handleBoardUpdate(board, update) {
    if (!testHandlers.has(board)) testHandlers.set(board, buildBoardHandler(board, api, botInfo));
    return testHandlers.get(board)(update);
  }

  return {
    handleControlUpdate,
    handleBoardUpdate,
    isAdmin: (userId) => isAnyAdmin(db, config.adminId, userId),
    botManager,
    auth,
    runners,
    anyBroadcastRunning: () => [...runners.values()].some((r) => r.isRunning()),
    /** Resolves when every broadcast that is sending has finished. */
    async waitForBroadcasts() {
      const active = [...runners.values()].map((r) => r.active).filter(Boolean);
      await Promise.all(active);
    },
  };
}
