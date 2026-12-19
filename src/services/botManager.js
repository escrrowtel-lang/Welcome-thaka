// Runs one long-polling loop per board bot (boards 1-5). The control bot (BOT_TOKEN)
// is polled by the entry point, not here. A board bot handles its board's panel,
// user messages and join requests. Nothing here approves or declines join requests.

import { TelegramClient, TelegramApiError } from '../telegram/client.js';
import { classifyError } from '../telegram/errors.js';
import { runPolling } from '../bot/poller.js';
import { processOnce } from '../bot/dedupe.js';
import { decryptSecret, encryptSecret, tokenHint, deriveKey } from '../security/secrets.js';
import {
  boardKey,
  listRunnableBoards,
  setBoardStatus,
  setBoardToken as saveBoardToken,
  clearBoardToken as wipeBoardToken,
  findTelegramOwner,
} from '../db/repositories/bots.js';
import { getSetting, setSetting } from '../db/repositories/settings.js';

export const BOARD_COUNT = 5;
export const BOARD_ALLOWED_UPDATES = ['message', 'callback_query', 'chat_join_request', 'my_chat_member'];
const offsetKey = (key) => `offset:${key}`;

export class DuplicateBotError extends Error {
  constructor(message = 'Ye bot pehle se kisi board ke roop mein add hai, ya ye control bot hai.') {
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

  /** Validates a token with Telegram, makes sure it is not used elsewhere, and returns its identity. */
  async function probeToken(token, { exceptBoard = null } = {}) {
    const me = await clientFor(token).call('getMe'); // throws TelegramApiError for a bad token
    const telegramId = String(me.id);
    const owner = await findTelegramOwner(db, telegramId, { exceptBoard, controlId: controlTelegramId });
    if (owner) throw new DuplicateBotError();
    return { telegramId, username: me.username ?? null };
  }

  function requireSecretKey() {
    if (!config.secretKey) throw new Error('BOT_SECRET_KEY is not set on the server, so tokens cannot be stored.');
  }

  return {
    /** Starts polling for every stored, active board bot. */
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

    isBoardRunning: (board) => running.has(boardKey(board)),
    runningCount: () => running.size,
    /** The running Telegram client for a board's primary bot, or null if it is not running. */
    apiForBoard: (board) => running.get(boardKey(board))?.api ?? null,

    async stopAll() {
      const entries = [...running.values()];
      for (const e of entries) e.controller.abort();
      await Promise.all(entries.map((e) => e.promise));
      running.clear();
    },
  };
}

export { TelegramApiError, classifyError };
