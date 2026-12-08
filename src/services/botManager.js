// Runs one long-polling loop per running bot:
//   - the control bot (BOT_TOKEN) is polled by the entry point, not here;
//   - one primary bot per board (boards 1-5), with the board panel, user messages
//     and join requests for that board;
//   - helper bots (up to five per board), which only handle join requests for their board.
//
// A helper bot records the join request and sends the welcome DM itself, so the DM
// comes from the bot the requester interacted with. Nothing here approves or declines.

import { TelegramClient, TelegramApiError } from '../telegram/client.js';
import { classifyError } from '../telegram/errors.js';
import { runPolling, HELPER_ALLOWED_UPDATES } from '../bot/poller.js';
import { processOnce } from '../bot/dedupe.js';
import { decryptSecret, encryptSecret, tokenHint, deriveKey } from '../security/secrets.js';
import { handleJoinRequest } from './welcome.js';
import {
  boardKey,
  helperKey,
  insertBot,
  listRunnableBots,
  listRunnableBoards,
  setBotStatus,
  setBoardStatus,
  setBoardToken as saveBoardToken,
  clearBoardToken as wipeBoardToken,
  removeBot,
  countHelperBots,
  findTelegramOwner,
  getBotById,
} from '../db/repositories/bots.js';
import { getSetting, setSetting } from '../db/repositories/settings.js';

export const MAX_HELPER_BOTS = 5; // per board
export const BOARD_COUNT = 5;
export const BOARD_ALLOWED_UPDATES = ['message', 'callback_query', 'chat_join_request', 'my_chat_member'];
const offsetKey = (key) => `offset:${key}`;

export class BotLimitError extends Error {
  constructor() { super(`Is board mein sirf ${MAX_HELPER_BOTS} helper bots allowed hain.`); this.name = 'BotLimitError'; }
}
export class DuplicateBotError extends Error {
  constructor(message = 'Ye bot pehle se kisi board ya helper ke roop mein add hai, ya ye control bot hai.') {
    super(message);
    this.name = 'DuplicateBotError';
  }
}

/**
 * @param {object} deps
 * @param {(board: number, api: object, botInfo: {id: number, username: string | null}) => (update: object) => Promise<unknown>} deps.buildBoardHandler
 *   Builds the update handler for a board's primary bot (routing, panel, DMs).
 */
export function createBotManager({
  db, config, logger, now = Date.now, baseUrl, controlTelegramId,
  buildBoardHandler, onStatusChange = () => {}, clientFactory = null,
}) {
  const tokenKey = config.secretKey ? deriveKey(config.secretKey) : null;
  const running = new Map(); // key -> { controller, promise, api }

  function clientFor(token) {
    return clientFactory ? clientFactory(token) : new TelegramClient({ token, baseUrl });
  }

  function startLoop(key, api, allowedUpdates, handle, onFatal, label) {
    if (running.has(key)) return;
    const controller = new AbortController();
    const promise = (async () => {
      try { await api.call('deleteWebhook', { drop_pending_updates: false }); } catch { /* ignored */ }
      await runPolling({
        api,
        allowedUpdates,
        getOffset: async () => Number((await getSetting(db, offsetKey(key))) ?? 0),
        setOffset: (o) => setSetting(db, offsetKey(key), o),
        logger,
        signal: controller.signal,
        handle,
        onFatal,
      });
    })().catch((err) => logger.error('bot poller crashed', { bot: label, error: err }));
    running.set(key, { controller, promise, api });
    logger.info('bot polling started', { bot: label, key });
  }

  function stopLoop(key) {
    const entry = running.get(key);
    if (!entry) return Promise.resolve();
    entry.controller.abort();
    running.delete(key);
    return entry.promise;
  }

  function startBoard(board, token, identity) {
    const key = boardKey(board);
    const api = clientFor(token);
    const handle = buildBoardHandler(board, api, identity);
    startLoop(key, api, BOARD_ALLOWED_UPDATES, handle, async () => {
      await setBoardStatus(db, board, 'invalid', now());
      running.delete(key);
      onStatusChange({ kind: 'board', board, status: 'invalid' });
    }, `board ${board}`);
  }

  function startHelper(bot, token) {
    const key = helperKey(bot.id);
    const api = clientFor(token);
    const handle = (update) => processOnce(db, key, update, async (u) => {
      if (u.chat_join_request) {
        return handleJoinRequest({ db, api, logger, board: bot.board, botKey: key, now: now() }, u.chat_join_request);
      }
      return { outcome: 'ignored', reason: 'helper_handles_join_requests_only' };
    }, now);
    startLoop(key, api, HELPER_ALLOWED_UPDATES, handle, async () => {
      await setBotStatus(db, bot.id, 'invalid', now());
      running.delete(key);
      onStatusChange({ kind: 'helper', id: bot.id, label: bot.label, status: 'invalid' });
    }, `helper ${bot.label}`);
  }

  /** Validates a token with Telegram, makes sure it is not used elsewhere, and returns its identity. */
  async function probeToken(token, { exceptBoard = null, exceptHelperId = null } = {}) {
    const me = await clientFor(token).call('getMe'); // throws TelegramApiError for a bad token
    const telegramId = String(me.id);
    const owner = await findTelegramOwner(db, telegramId, { exceptBoard, controlId: controlTelegramId });
    if (owner && !(owner.kind === 'helper' && owner.id === exceptHelperId)) throw new DuplicateBotError();
    return { telegramId, username: me.username ?? null };
  }

  function requireSecretKey() {
    if (!config.secretKey) throw new Error('BOT_SECRET_KEY is not set on the server, so tokens cannot be stored.');
  }

  return {
    /** Starts polling for every stored, active board bot and helper bot. */
    async startAll() {
      for (const row of await listRunnableBoards(db)) {
        if (!config.secretKey) break;
        try {
          const token = decryptSecret(tokenKey, row.token_enc);
          startBoard(row.board_no, token, { id: Number(row.telegram_id), username: row.username ?? null });
        } catch {
          await setBoardStatus(db, row.board_no, 'invalid', now());
          logger.error('could not decrypt a board token; check BOT_SECRET_KEY', { board: row.board_no });
        }
      }
      const helpers = await listRunnableBots(db);
      if (!config.secretKey) {
        if (helpers.length > 0) logger.error('helper bots exist but BOT_SECRET_KEY is missing; they will not run', { count: helpers.length });
        return;
      }
      for (const bot of helpers) {
        try {
          startHelper({ id: bot.id, board: Number(bot.board_no), label: bot.label }, decryptSecret(tokenKey, bot.token_enc));
        } catch {
          await setBotStatus(db, bot.id, 'invalid', now());
          logger.error('could not decrypt a helper bot token; check BOT_SECRET_KEY', { bot: bot.label });
        }
      }
    },

    /** Sets or replaces a board's primary bot token. The board's data stays as it is. */
    async setBoardToken(board, token) {
      requireSecretKey();
      const { telegramId, username } = await probeToken(token, { exceptBoard: board });
      await stopLoop(boardKey(board));
      await saveBoardToken(db, board, {
        tokenEnc: encryptSecret(tokenKey, token),
        tokenHint: tokenHint(token),
        telegramId,
        username,
        now: now(),
      });
      startBoard(board, token, { id: Number(telegramId), username });
      logger.info('board token set', { board });
      return { username };
    },

    /** Stops a board's bot and forgets its token. Data is kept. */
    async clearBoardToken(board) {
      await stopLoop(boardKey(board));
      await wipeBoardToken(db, board, now());
      logger.info('board token cleared', { board });
    },

    /** Adds a helper bot to one board. */
    async addBot(board, { token, label }) {
      requireSecretKey();
      if ((await countHelperBots(db, board)) >= MAX_HELPER_BOTS) throw new BotLimitError();
      const { telegramId, username } = await probeToken(token);
      const cleanLabel = String(label || 'helper').slice(0, 40);
      const id = await insertBot(db, board, {
        label: cleanLabel,
        tokenEnc: encryptSecret(tokenKey, token),
        tokenHint: tokenHint(token),
        telegramId,
        username,
        now: now(),
      });
      startHelper({ id, board, label: cleanLabel }, token);
      return { id, username, label: cleanLabel };
    },

    async removeHelperBot(id) {
      const row = await getBotById(db, id);
      if (!row || row.status === 'removed') return false;
      await stopLoop(helperKey(id));
      await removeBot(db, id, now());
      logger.info('helper bot removed', { bot_id: id, board: row.board_no });
      return true;
    },

    isBoardRunning: (board) => running.has(boardKey(board)),
    isHelperRunning: (id) => running.has(helperKey(id)),
    runningCount: () => running.size,

    async stopAll() {
      const entries = [...running.values()];
      for (const e of entries) e.controller.abort();
      await Promise.all(entries.map((e) => e.promise));
      running.clear();
    },
  };
}

export { TelegramApiError, classifyError };
