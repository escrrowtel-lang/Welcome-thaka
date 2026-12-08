// Long-polling loop for getUpdates. Keeps running through network errors with
// exponential backoff, and persists the offset after each update so restarts
// do not replay work.

import { TelegramApiError } from '../telegram/client.js';
import { classifyError } from '../telegram/errors.js';

export const ALLOWED_UPDATES = ['message', 'callback_query', 'chat_join_request', 'my_chat_member'];
// Helper bots only need join requests (and membership changes for logging).
export const HELPER_ALLOWED_UPDATES = ['chat_join_request', 'my_chat_member'];

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} deps
 * @param {{call: Function}} deps.api
 * @param {(update: object) => Promise<unknown>} deps.handle
 * @param {() => Promise<number>} deps.getOffset
 * @param {(offset: number) => Promise<void>} deps.setOffset
 * @param {object} deps.logger
 * @param {AbortSignal} deps.signal
 * @param {(state: {ok: boolean, reason?: string}) => void} [deps.onPoll]
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 */
export async function runPolling({ api, handle, getOffset, setOffset, logger, signal, onPoll = () => {}, onFatal = () => {}, allowedUpdates = ALLOWED_UPDATES, sleep = sleepMs }) {
  let backoff = 1000;
  while (!signal.aborted) {
    let updates;
    try {
      updates = await api.call(
        'getUpdates',
        { offset: await getOffset(), timeout: 50, allowed_updates: allowedUpdates },
        { timeoutMs: 75000, signal },
      );
      backoff = 1000;
      onPoll({ ok: true });
    } catch (err) {
      if (signal.aborted) break;
      const c = classifyError(err);
      // 401/404 from getUpdates means the token was revoked or regenerated. Retrying cannot help.
      if (err instanceof TelegramApiError && (err.code === 401 || err.code === 404)) {
        onFatal({ reason: 'token_rejected' });
        logger.error('token rejected by Telegram; polling stopped for this bot');
        break;
      }
      onPoll({ ok: false, reason: c.reason });
      const hint = err instanceof TelegramApiError && err.code === 409
        ? ' Another process may be polling this bot token. Stop the other instance.'
        : '';
      logger.warn(`getUpdates failed; retrying in ${backoff} ms.${hint}`, { reason: c.reason });
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30000);
      continue;
    }

    for (const update of updates) {
      if (signal.aborted) break;
      try {
        await handle(update);
      } catch (err) {
        // A failing update must not block the queue. Log it and move on.
        logger.error('update handling failed', { update_id: update.update_id, error: err });
      }
      await setOffset(update.update_id + 1);
    }
  }
}
