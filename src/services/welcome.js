// Join-request handling: records the request as PENDING and sends a welcome DM.
//
// By default this module never approves, declines, or otherwise changes a join
// request: the DM says the request was received and is pending, and a DM's
// delivery result is stored only after Telegram confirms the API call
// succeeded. A destination may opt in (auto_accept_on_dm_failure) to having a
// request approved automatically once its welcome DM still cannot be
// delivered after one retry — see retryJoinRequestDm and
// services/joinRequestRetry.js for the retry/approval path.

import { DELIVERY_REASONS, classifyError } from '../telegram/errors.js';
import { findActiveByChatId } from '../db/repositories/destinations.js';
import {
  findJoinRequest, insertJoinRequestIfNew, setDmResult, markAutoAccepted, clearRetry,
} from '../db/repositories/joinRequests.js';
import { upsertBotUser } from '../db/repositories/users.js';
import { truncate, isSafeHttpsUrl } from './validation.js';

// "Try twice (~30s apart), then let them in": the DM is attempted once when the
// request arrives and, for destinations that opted in, once more after this
// delay; if that retry also fails the request is approved automatically.
export const DM_RETRY_DELAY_MS = 30_000;
export const MAX_DM_ATTEMPTS = 2;

export const DEFAULT_WELCOME_TEXT = [
  'Hello {first_name}!',
  '',
  'We received your request to join {chat_title}. It is still pending review by the administrators.',
  'Receiving this message does not mean your request has been approved.',
].join('\n');

export const PLACEHOLDERS = Object.freeze([
  'first_name', 'last_name', 'full_name', 'username', 'chat_title', 'chat_username',
]);

/**
 * Replaces {placeholders} with values. Unknown placeholders are left unchanged.
 * Output is plain text, so values need no escaping.
 */
export function renderTemplate(template, vars) {
  return String(template).replace(/\{([a-z_]+)\}/g, (match, key) => {
    if (!Object.prototype.hasOwnProperty.call(vars, key)) return match;
    return String(vars[key] ?? '');
  });
}

/** Builds placeholder values from Telegram user and chat objects. */
export function buildTemplateVars({ user, chat }) {
  const firstName = user?.first_name ?? '';
  const lastName = user?.last_name ?? '';
  return {
    first_name: firstName,
    last_name: lastName,
    full_name: [firstName, lastName].filter(Boolean).join(' '),
    username: user?.username ?? '',
    chat_title: chat?.title ?? '',
    chat_username: chat?.username ?? '',
  };
}

/**
 * Builds the Telegram payload for a destination's welcome message.
 * Buttons, top to bottom: link 1 (if set), link 2 (if set), Share (if a
 * target exists). The share target is the chat's public link, or link 1 when
 * the chat has no public username.
 * @returns {{text: string, mediaType: 'photo' | 'video' | null, mediaFileId: string | null, replyMarkup: object | null}}
 */
export function buildWelcomePayload(dest, vars, { chatUsername = null } = {}) {
  const template = dest.welcome_text && dest.welcome_text.trim() !== '' ? dest.welcome_text : DEFAULT_WELCOME_TEXT;
  const text = renderTemplate(template, vars);

  const rows = [];
  const link1 = dest.button_label && dest.button_label.trim() !== '' && isSafeHttpsUrl(dest.extra_url)
    ? { text: dest.button_label.trim().slice(0, 40), url: dest.extra_url }
    : null;
  const link2 = dest.button2_label && dest.button2_label.trim() !== '' && isSafeHttpsUrl(dest.button2_url)
    ? { text: dest.button2_label.trim().slice(0, 40), url: dest.button2_url }
    : null;
  if (link1) rows.push([link1]);
  if (link2) rows.push([link2]);

  const shareTarget = chatUsername ? `https://t.me/${chatUsername}` : (link1 ? link1.url : null);
  if (shareTarget) {
    rows.push([{
      text: '📤 Share',
      url: `https://t.me/share/url?url=${encodeURIComponent(shareTarget)}&text=${encodeURIComponent(dest.title ?? '')}`,
    }]);
  }

  const hasMedia = Boolean(dest.welcome_image_file_id);
  return {
    text,
    mediaType: hasMedia ? (dest.welcome_media_type === 'video' ? 'video' : 'photo') : null,
    mediaFileId: hasMedia ? dest.welcome_image_file_id : null,
    replyMarkup: rows.length > 0 ? { inline_keyboard: rows } : null,
  };
}

/**
 * Sends the welcome DM to the requester's private chat. Never throws.
 * @returns {Promise<{status: 'sent' | 'failed' | 'skipped', reason: string, error: string | null}>}
 */
export async function sendWelcomeDm({ api, logger, dest, vars, userChatId, chatUsername = null }) {
  const payload = buildWelcomePayload(dest, vars, { chatUsername });
  const markup = payload.replyMarkup ? { reply_markup: payload.replyMarkup } : {};

  if (userChatId == null) {
    return { status: 'skipped', reason: 'no_private_chat', error: null };
  }

  let usedFallback = false;
  try {
    if (payload.mediaFileId) {
      try {
        const method = payload.mediaType === 'video' ? 'sendVideo' : 'sendPhoto';
        const field = payload.mediaType === 'video' ? 'video' : 'photo';
        await api.call(method, {
          chat_id: userChatId,
          [field]: payload.mediaFileId,
          caption: truncate(payload.text, 1024),
          ...markup,
        });
        return { status: 'sent', reason: DELIVERY_REASONS.DELIVERED, error: null };
      } catch (err) {
        const c = classifyError(err);
        // Retrying as text is pointless for these: the user is unreachable or we are throttled.
        if (c.reason === DELIVERY_REASONS.BLOCKED || c.reason === DELIVERY_REASONS.NETWORK
          || c.reason === DELIVERY_REASONS.RATE_LIMITED || c.reason === DELIVERY_REASONS.CHAT_UNAVAILABLE) {
          throw err;
        }
        // Bad media reference: fall back to the text so the user still gets the message.
        logger?.warn('welcome media failed; sending text fallback', {
          destination_id: dest.id,
          reason: c.reason,
        });
        usedFallback = true;
      }
    }

    await api.call('sendMessage', {
      chat_id: userChatId,
      text: truncate(payload.text, 4096),
      ...markup,
    });
    return {
      status: 'sent',
      reason: usedFallback ? 'text_fallback' : DELIVERY_REASONS.DELIVERED,
      error: null,
    };
  } catch (err) {
    const c = classifyError(err);
    return { status: 'failed', reason: c.reason, error: truncate(c.message, 300) };
  }
}

/**
 * Handles one Telegram chat_join_request update.
 * Returns an outcome object for logging and tests.
 */
export async function handleJoinRequest({ db, api, logger, botKey = null, now = Date.now() }, joinRequest) {
  const chatId = String(joinRequest.chat?.id ?? '');
  const dest = findActiveByChatId(db, chatId);
  if (!dest) return { outcome: 'ignored', reason: 'unknown_chat' };
  if (!dest.enabled) return { outcome: 'ignored', reason: 'destination_disabled' };

  const requestedAt = Number(joinRequest.date) * 1000;
  if (!Number.isFinite(requestedAt) || requestedAt <= 0) {
    logger.warn('join request without a valid date; ignored', { destination_id: dest.id });
    return { outcome: 'ignored', reason: 'invalid_date' };
  }

  const userId = joinRequest.from?.id;
  if (userId == null) return { outcome: 'ignored', reason: 'no_user' };

  const userChatId = joinRequest.user_chat_id ?? null;
  const inserted = insertJoinRequestIfNew(db, {
    destinationId: dest.id,
    userId,
    username: joinRequest.from?.username ?? null,
    firstName: joinRequest.from?.first_name ?? null,
    lastName: joinRequest.from?.last_name ?? null,
    userChatId,
    requestedAt,
    botKey,
    now,
  });
  if (!inserted) {
    // Repeated update for the same request: do not count it or DM again.
    return { outcome: 'duplicate' };
  }

  const vars = buildTemplateVars({ user: joinRequest.from, chat: joinRequest.chat });
  const result = await sendWelcomeDm({
    api,
    logger,
    dest,
    vars,
    userChatId,
    chatUsername: joinRequest.chat?.username ?? null,
  });

  const row = findJoinRequest(db, { destinationId: dest.id, userId, requestedAt });
  const retryable = result.status === 'failed' && dest.auto_accept_on_dm_failure === 1 && userChatId != null;
  setDmResult(db, row.id, {
    status: result.status,
    reason: result.reason,
    error: result.error,
    dmAttempts: 1,
    nextRetryAt: retryable ? now + DM_RETRY_DELAY_MS : null,
    now,
  });
  if (result.status === 'sent') {
    // The welcome DM reached them, so the bot now has an open chat with this
    // user — eligible for future broadcasts, same as someone who messaged the
    // bot directly (see db/repositories/users.js).
    upsertBotUser(db, { userId, username: joinRequest.from?.username ?? null, now });
  }

  logger.info('join request recorded', {
    destination_id: dest.id,
    chat_id: chatId,
    user_id: String(userId),
    dm_status: result.status,
    dm_reason: result.reason,
    dm_retry_scheduled: retryable,
  });
  return { outcome: 'recorded', dm: result };
}

/**
 * Retries a failed welcome DM for a destination that opted into
 * auto_accept_on_dm_failure. If this retry also fails (or there is no stored
 * user_chat_id to retry with at all — e.g. backlog from before this feature,
 * or before auto-accept was turned on for this destination, where user_chat_id
 * was never recorded), the join request is approved automatically (via `api`,
 * the same bot that received it) so the user is not left stuck outside the
 * chat just because the bot could not reach them. Never throws; stops
 * retrying a row rather than looping forever.
 * @returns {Promise<{outcome: 'sent' | 'auto_accepted' | 'stopped' | 'retry_scheduled', reason?: string}>}
 */
export async function retryJoinRequestDm({ db, api, logger, dest, now = Date.now }, row) {
  if (!dest || !dest.enabled || dest.auto_accept_on_dm_failure !== 1) {
    clearRetry(db, row.id);
    return { outcome: 'stopped', reason: 'destination_no_longer_eligible' };
  }

  let result = { status: 'failed', reason: 'no_private_chat', error: null };
  if (row.user_chat_id != null) {
    const vars = buildTemplateVars({
      user: { first_name: row.first_name, last_name: row.last_name, username: row.username },
      chat: { title: dest.title, username: dest.username },
    });
    result = await sendWelcomeDm({
      api, logger, dest, vars, userChatId: row.user_chat_id, chatUsername: dest.username ?? null,
    });
  }

  if (result.status !== 'failed') {
    setDmResult(db, row.id, {
      status: result.status, reason: result.reason, error: result.error,
      dmAttempts: row.dm_attempts + 1, nextRetryAt: null, now: now(),
    });
    if (result.status === 'sent') {
      upsertBotUser(db, { userId: row.user_id, username: row.username, now: now() });
    }
    logger.info('delayed welcome DM delivered on retry', { destination_id: dest.id, user_id: row.user_id });
    return { outcome: 'sent' };
  }

  const attempts = row.dm_attempts + 1;
  if (row.user_chat_id != null && attempts < MAX_DM_ATTEMPTS) {
    setDmResult(db, row.id, {
      status: 'failed', reason: result.reason, error: result.error,
      dmAttempts: attempts, nextRetryAt: now() + DM_RETRY_DELAY_MS, now: now(),
    });
    return { outcome: 'retry_scheduled' };
  }

  // Out of retries (or nothing to retry with): let them in even though the
  // bot could never reach them.
  setDmResult(db, row.id, {
    status: 'failed', reason: result.reason, error: result.error,
    dmAttempts: attempts, nextRetryAt: null, now: now(),
  });
  try {
    await api.call('approveChatJoinRequest', { chat_id: dest.chat_id, user_id: Number(row.user_id) });
    markAutoAccepted(db, row.id, { now: now() });
    logger.info('join request auto-accepted after DM kept failing', {
      destination_id: dest.id, user_id: row.user_id, dm_reason: result.reason,
    });
    return { outcome: 'auto_accepted' };
  } catch (err) {
    const c = classifyError(err);
    logger.warn('auto-accept after DM failure was rejected by Telegram', {
      destination_id: dest.id, user_id: row.user_id, reason: c.reason,
    });
    return { outcome: 'stopped', reason: c.reason };
  }
}
