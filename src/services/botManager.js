// Runs one long-polling loop per helper bot. The primary bot (BOT_TOKEN) is
// polled by the entry point and also runs the admin panel.
//
// A helper bot only handles join requests: the join request is recorded and the
// welcome DM is sent by the same bot that received it, so the DM comes from the
// bot the requester interacted with.

import { TelegramClient, TelegramApiError } from '../telegram/client.js';
import { classifyError } from '../telegram/errors.js';
import { runPolling, HELPER_ALLOWED_UPDATES } from '../bot/poller.js';
import { decryptSecret, encryptSecret, tokenHint, deriveKey } from '../security/secrets.js';
import { handleJoinRequest } from './welcome.js';
import { botKey as keyFor, insertBot, listRunnableBots, setBotStatus, removeBot, findByTelegramId, countHelperBots, PRIMARY_KEY } from '../db/repositories/bots.js';
import { hasProcessedUpdate, markUpdateProcessed } from '../db/repositories/updates.js';
import { getSetting, setSetting } from '../db/repositories/settings.js';

export const MAX_HELPER_BOTS = 5;
const offsetKey = (key) => `offset:${key}`;

export class BotLimitError extends Error {
  constructor() { super(`You can add at most ${MAX_HELPER_BOTS} helper bots.`); this.name = 'BotLimitError'; }
}
export class DuplicateBotError extends Error {
  constructor() { super('This bot is already added (or it is the main bot).'); this.name = 'DuplicateBotError'; }
}

export function createBotManager({ db, config, logger, now = Date.now, baseUrl, primaryTelegramId, onStatusChange = () => {}, clientFactory = null }) {
  const tokenKey = config.secretKey ? deriveKey(config.secretKey) : null;
  const running = new Map(); // botKey -> { controller, promise, api, username }

  function clientFor(token) {
    return clientFactory ? clientFactory(token) : new TelegramClient({ token, baseUrl });
  }

  function startPolling(bot, token) {
    const key = keyFor(bot.id);
    if (running.has(key)) return;
    const api = clientFor(token);
    const controller = new AbortController();

    const promise = (async () => {
      try { await api.call('deleteWebhook', { drop_pending_updates: false }); } catch { /* ignored */ }
      await runPolling({
        api,
        allowedUpdates: HELPER_ALLOWED_UPDATES,
        getOffset: () => Number(getSetting(db, offsetKey(key)) ?? 0),
        setOffset: (o) => setSetting(db, offsetKey(key), o),
        logger,
        signal: controller.signal,
        handle: async (update) => {
          if (hasProcessedUpdate(db, key, update.update_id)) return;
          if (update.chat_join_request) {
            await handleJoinRequest({ db, api, logger, botKey: key, now: now() }, update.chat_join_request);
          }
          markUpdateProcessed(db, key, update.update_id, now());
        },
        onFatal: () => {
          setBotStatus(db, bot.id, 'invalid', now());
          running.delete(key);
          onStatusChange({ id: bot.id, label: bot.label, status: 'invalid' });
        },
      });
    })().catch((err) => logger.error('helper bot poller crashed', { bot: bot.label, error: err }));

    running.set(key, { controller, promise, api });
    logger.info('helper bot polling started', { bot: bot.label, key });
  }

  function stopPolling(bot) {
    const key = keyFor(bot.id);
    const entry = running.get(key);
    if (!entry) return Promise.resolve();
    entry.controller.abort();
    running.delete(key);
    return entry.promise;
  }

  /** Validates a token with Telegram and stores it encrypted. Starts polling right away. */
  async function addBot({ token, label }) {
    if (!config.secretKey) throw new Error('BOT_SECRET_KEY is not set on the server, so tokens cannot be stored.');
    if (countHelperBots(db) >= MAX_HELPER_BOTS) throw new BotLimitError();

    const probe = clientFor(token);
    const me = await probe.call('getMe'); // throws TelegramApiError for a bad token
    const telegramId = String(me.id);
    if (telegramId === String(primaryTelegramId) || findByTelegramId(db, telegramId)) throw new DuplicateBotError();

    const id = insertBot(db, {
      label: label.slice(0, 40),
      tokenEnc: encryptSecret(tokenKey, token),
      tokenHint: tokenHint(token),
      telegramId,
      username: me.username ?? null,
      now: now(),
    });
    const bot = { id, label: label.slice(0, 40) };
    startPolling(bot, token);
    return { id, username: me.username ?? null, label: bot.label };
  }

  async function removeHelperBot(id) {
    const row = db.prepare('SELECT id, label FROM bots WHERE id = ?').get(id);
    if (!row) return false;
    await stopPolling(row);
    removeBot(db, id, now());
    logger.info('helper bot removed', { bot: row.label });
    return true;
  }

  return {
    /** Starts polling for every stored, active helper bot. */
    startAll() {
      if (!config.secretKey) {
        const count = listRunnableBots(db).length;
        if (count > 0) logger.error('helper bots exist but BOT_SECRET_KEY is missing; they will not run', { count });
        return;
      }
      for (const bot of listRunnableBots(db)) {
        try {
          const token = decryptSecret(tokenKey, bot.token_enc);
          startPolling({ id: bot.id, label: bot.label }, token);
        } catch {
          setBotStatus(db, bot.id, 'invalid', now());
          logger.error('could not decrypt a helper bot token; check BOT_SECRET_KEY', { bot: bot.label });
        }
      }
    },
    addBot,
    removeHelperBot,
    runningCount: () => running.size,
    /** The Telegram client for a running helper bot's key, or null if it is not running. */
    apiFor: (key) => running.get(key)?.api ?? null,
    async stopAll() {
      const entries = [...running.values()];
      for (const e of entries) e.controller.abort();
      await Promise.all(entries.map((e) => e.promise));
      running.clear();
    },
    isRunning: (id) => running.has(keyFor(id)),
  };
}

export { PRIMARY_KEY, TelegramApiError, classifyError };
