// Broadcast execution. Only one broadcast runs at a time. Recipients are users
// who have messaged the bot privately (bot_users), so the bot never messages
// arbitrary IDs. Sends are paced by BROADCAST_PER_SECOND and retried once after
// a 429 response. Users who have blocked the bot are marked and skipped later.

import { classifyError, DELIVERY_REASONS } from '../telegram/errors.js';
import {
  claimForSending,
  finishBroadcast,
  getBroadcast,
  updateBroadcastProgress,
} from '../db/repositories/broadcasts.js';
import { countRecipients, markBlocked, recipientBatch } from '../db/repositories/users.js';

export const BATCH_SIZE = 25;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class BroadcastRunner {
  /**
   * @param {object} deps
   * @param {object} deps.db database client (see src/db/client.js)
   * @param {number} deps.board board number (1-5) whose users receive this broadcast
   * @param {{call: Function}} deps.api
   * @param {object} deps.logger
   * @param {number} deps.perSecond
   * @param {(ms: number) => Promise<void>} [deps.sleep]
   * @param {() => number} [deps.now]
   */
  constructor({ db, board, api, logger, perSecond, sleep = defaultSleep, now = Date.now }) {
    this.db = db;
    this.board = board;
    this.api = api;
    this.logger = logger;
    this.gapMs = Math.ceil(1000 / perSecond);
    this.sleep = sleep;
    this.now = now;
    this.active = null; // Promise for the broadcast in progress
    this.activeId = null;
  }

  isRunning() {
    return this.active !== null;
  }

  /**
   * Starts a draft broadcast in the background. Returns { started, reason }.
   * Duplicate confirmations for the same draft are rejected by the database claim.
   *
   * `onProgress`, if given, is called with { sent, failed, total, status } after
   * every batch (status: 'progress') and once more when the run ends (status:
   * 'completed' or 'interrupted') — so a caller can keep a single admin-facing
   * message updated live, not just report a summary at the very end. A failure in
   * onProgress itself never affects delivery: errors are caught and logged.
   */
  async start(broadcastId, { onProgress = null } = {}) {
    if (this.active) return { started: false, reason: 'another_broadcast_running' };
    const total = await countRecipients(this.db, this.board);
    if (!(await claimForSending(this.db, broadcastId, { total, now: this.now() }))) {
      return { started: false, reason: 'not_a_draft' };
    }
    this.activeId = broadcastId;
    this.active = this.execute(broadcastId, { onProgress, total }).finally(() => {
      this.active = null;
      this.activeId = null;
    });
    return { started: true, total, promise: this.active };
  }

  async reportProgress(onProgress, payload) {
    if (!onProgress) return;
    try {
      await onProgress(payload);
    } catch (err) {
      this.logger.warn('broadcast onProgress callback failed', { broadcast_id: payload.broadcastId, error: err });
    }
  }

  async execute(broadcastId, { onProgress = null, total = 0 } = {}) {
    const broadcast = await getBroadcast(this.db, broadcastId);
    let sent = 0;
    let failed = 0;
    let afterUserId = '';
    try {
      for (;;) {
        const batch = await recipientBatch(this.db, this.board, { afterUserId, limit: BATCH_SIZE });
        if (batch.length === 0) break;

        for (const userId of batch) {
          const ok = await this.deliver(broadcast, userId);
          if (ok) sent += 1;
          else failed += 1;
          await this.sleep(this.gapMs);
        }

        afterUserId = batch[batch.length - 1];
        await updateBroadcastProgress(this.db, broadcastId, { sent, failed });
        await this.reportProgress(onProgress, { broadcastId, sent, failed, total, status: 'progress' });
      }
      await finishBroadcast(this.db, broadcastId, { status: 'completed', sent, failed, now: this.now() });
      this.logger.info('broadcast completed', { broadcast_id: broadcastId, sent, failed });
      await this.reportProgress(onProgress, { broadcastId, sent, failed, total, status: 'completed' });
      return { sent, failed, status: 'completed' };
    } catch (err) {
      await updateBroadcastProgress(this.db, broadcastId, { sent, failed });
      await finishBroadcast(this.db, broadcastId, { status: 'interrupted', sent, failed, now: this.now() });
      this.logger.error('broadcast interrupted', { broadcast_id: broadcastId, error: err });
      await this.reportProgress(onProgress, { broadcastId, sent, failed, total, status: 'interrupted' });
      return { sent, failed, status: 'interrupted' };
    }
  }

  /** Sends one message. Returns true only when Telegram confirmed delivery. */
  async deliver(broadcast, userId) {
    const send = () => (broadcast.kind === 'photo'
      ? this.api.call('sendPhoto', {
        chat_id: userId,
        photo: broadcast.photo_file_id,
        caption: broadcast.text ?? '',
      })
      : this.api.call('sendMessage', { chat_id: userId, text: broadcast.text ?? '' }));

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await send();
        return true;
      } catch (err) {
        const c = classifyError(err);
        if (c.reason === DELIVERY_REASONS.RATE_LIMITED && attempt === 1) {
          await this.sleep(((c.retryAfter ?? 1) + 0.5) * 1000);
          continue;
        }
        if (c.reason === DELIVERY_REASONS.BLOCKED) {
          await markBlocked(this.db, this.board, userId, this.now());
        }
        return false;
      }
    }
    return false;
  }
}
