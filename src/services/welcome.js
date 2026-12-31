// Join-request handling: records the request as PENDING and sends a welcome DM.
//
// This module never approves, declines, or otherwise changes a join request.
// The DM says the request was received and is pending. A DM's delivery result
// is stored only after Telegram confirms the API call succeeded.

import { DELIVERY_REASONS, classifyError } from '../telegram/errors.js';
import { findActiveByChatId } from '../db/repositories/destinations.js';
import {
  findJoinRequest, insertJoinRequestIfNew, setDmResult,
  recordApproveAttempt,
} from '../db/repositories/joinRequests.js';
import { getExtraMedia } from '../db/repositories/welcomeMedia.js';
import { upsertBotUser } from '../db/repositories/users.js';
import { truncate, isSafeHttpsUrl } from './validation.js';
import { welcomeMediaOptions } from './mediaProtect.js';
import { isAutoAcceptOn } from './autoAccept.js';

// If the welcome DM keeps failing, retry once after this delay; if it still fails,
// approve the request anyway so the user is not stuck behind a DM Telegram will not deliver.
export const DM_RETRY_DELAY_MS = 30_000;
export const MAX_DM_ATTEMPTS = 2;

// If the approveChatJoinRequest call itself fails after the DM step is done (rate
// limit, network blip, Telegram error), retry just that call — up to this many times,
// spaced the same as a DM retry — before giving up and logging it loudly instead of
// losing the request silently.
export const MAX_APPROVE_ATTEMPTS = 5;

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
 * Buttons, top to bottom: link 1 (if set), link 2 (if set), third button.
 * The third button is the admin's own link (share_url) when set, named share_label or "🔗 Link".
 * Otherwise it is the Share action (named share_label or "📤 Share"), which shares the chat's
 * public link, or link 1 when the chat has no public username.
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

  const shareLabel = dest.share_label && dest.share_label.trim() !== '' ? dest.share_label.trim().slice(0, 40) : null;
  if (isSafeHttpsUrl(dest.share_url)) {
    // Admin-set link for the third button.
    rows.push([{ text: shareLabel ?? '🔗 Link', url: dest.share_url }]);
  } else {
    const shareTarget = chatUsername ? `https://t.me/${chatUsername}` : (link1 ? link1.url : null);
    if (shareTarget) {
      rows.push([{
        text: shareLabel ?? '📤 Share',
        url: `https://t.me/share/url?url=${encodeURIComponent(shareTarget)}&text=${encodeURIComponent(dest.title ?? '')}`,
      }]);
    }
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
export async function sendWelcomeDm({
  api, logger, dest, vars, userChatId, chatUsername = null, extraMedia = null, protect = false, onMedia = null,
}) {
  const payload = buildWelcomePayload(dest, vars, { chatUsername });
  const markup = payload.replyMarkup ? { reply_markup: payload.replyMarkup } : {};
  // protect_content: the user cannot forward or save what the bot sent.
  const guard = protect ? { protect_content: true } : {};
  // Reports each media message so it can be deleted later. Never lets that break the DM.
  const track = async (messageId) => {
    if (!onMedia || messageId == null) return;
    try {
      await onMedia(messageId);
    } catch (err) {
      logger?.warn('could not schedule the media delete', { destination_id: dest.id, error: err?.message ?? String(err) });
    }
  };

  if (userChatId == null) {
    return { status: 'skipped', reason: 'no_private_chat', error: null };
  }

  // Slot 1 is the destination's main media; slot 2 (extraMedia) is optional.
  // Two media go as one album, because Telegram cannot attach buttons to an album.
  // The text and buttons follow in their own message.
  const primary = payload.mediaFileId ? { type: payload.mediaType, fileId: payload.mediaFileId } : extraMedia;
  const second = payload.mediaFileId && extraMedia ? extraMedia : null;
  const fatal = (reason) => reason === DELIVERY_REASONS.BLOCKED || reason === DELIVERY_REASONS.NETWORK
    || reason === DELIVERY_REASONS.RATE_LIMITED || reason === DELIVERY_REASONS.CHAT_UNAVAILABLE;

  let usedFallback = false;
  try {
    if (second) {
      try {
        const group = await api.call('sendMediaGroup', {
          chat_id: userChatId,
          media: [primary, second].map((m) => ({ type: m.type, media: m.fileId })),
          ...guard,
        });
        if (Array.isArray(group)) for (const m of group) await track(m?.message_id);
        await api.call('sendMessage', { chat_id: userChatId, text: truncate(payload.text, 4096), ...guard, ...markup });
        return { status: 'sent', reason: DELIVERY_REASONS.DELIVERED, error: null };
      } catch (err) {
        const c = classifyError(err);
        if (fatal(c.reason)) throw err;
        logger?.warn('welcome album failed; sending the first media alone', { destination_id: dest.id, reason: c.reason });
        usedFallback = true;
      }
    }

    if (primary) {
      try {
        const method = primary.type === 'video' ? 'sendVideo' : 'sendPhoto';
        const field = primary.type === 'video' ? 'video' : 'photo';
        const sent = await api.call(method, {
          chat_id: userChatId,
          [field]: primary.fileId,
          caption: truncate(payload.text, 1024),
          ...guard,
          ...markup,
        });
        await track(sent?.message_id);
        return { status: 'sent', reason: usedFallback ? 'media_fallback' : DELIVERY_REASONS.DELIVERED, error: null };
      } catch (err) {
        const c = classifyError(err);
        if (fatal(c.reason)) throw err;
        // Bad media reference: fall back to the text so the user still gets the message.
        logger?.warn('welcome media failed; sending text fallback', { destination_id: dest.id, reason: c.reason });
        usedFallback = true;
      }
    }

    await api.call('sendMessage', {
      chat_id: userChatId,
      text: truncate(payload.text, 4096),
      ...guard,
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
/** Approves one join request. Logs and returns false if Telegram refuses (for example the user already left). */
export async function approveAfterDm({ api, logger, board, joinRequest, destinationId }) {
  try {
    await api.call('approveChatJoinRequest', {
      chat_id: joinRequest.chat.id,
      user_id: joinRequest.from.id,
    });
    logger.info('join request approved after welcome DM', { board, destination_id: destinationId });
    return true;
  } catch (err) {
    logger.warn('auto-accept failed; the request stays pending', {
      board, destination_id: destinationId, reason: classifyError(err).reason,
    });
    return false;
  }
}

/**
 * Approves a request after its welcome DM step is done. If the approve call itself
 * fails, this does NOT drop the request: it schedules a retry of just the approve
 * (no DM resend), up to MAX_APPROVE_ATTEMPTS, and logs an error if it keeps failing
 * past that so it is never silently lost.
 */
async function approveOrScheduleRetry({ db, api, logger, board, chatId, userId, destinationId, row, now }) {
  const approved = await approveAfterDm({
    api, logger, board, joinRequest: { chat: { id: chatId }, from: { id: Number(userId) } }, destinationId,
  });
  if (approved) {
    await recordApproveAttempt(db, row.id, { approved: true, now: Date.now() });
    return { approved: true, gaveUp: false };
  }
  const attemptsSoFar = (row.approve_attempts ?? 0) + 1;
  if (attemptsSoFar >= MAX_APPROVE_ATTEMPTS) {
    await recordApproveAttempt(db, row.id, { approved: false, nextRetryAt: null, now: Date.now() });
    logger.error('approve kept failing after the welcome DM step; giving up on retrying automatically — check this request in the group', {
      board, destination_id: destinationId, user_id: String(userId), attempts: attemptsSoFar,
    });
    return { approved: false, gaveUp: true };
  }
  await recordApproveAttempt(db, row.id, { approved: false, nextRetryAt: now + DM_RETRY_DELAY_MS, now: Date.now() });
  return { approved: false, gaveUp: false };
}

export async function handleJoinRequest({
  db, api, logger, board, botKey = null, now = Date.now(),
}, joinRequest) {
  const chatId = String(joinRequest.chat?.id ?? '');
  const dest = await findActiveByChatId(db, board, chatId);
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
  const inserted = await insertJoinRequestIfNew(db, board, {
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
    extraMedia: await getExtraMedia(db, dest.id),
    chatUsername: joinRequest.chat?.username ?? null,
    ...(await welcomeMediaOptions(db, board, userChatId)),
  });

  if (result.status === 'sent') {
    // The DM landed in this user's private chat with the bot, so they are now a
    // reachable user for broadcasts — not just people who message the bot directly.
    await upsertBotUser(db, board, { userId, username: joinRequest.from?.username ?? null, now });
  }

  const row = await findJoinRequest(db, { destinationId: dest.id, userId, requestedAt });
  const autoAcceptOn = await isAutoAcceptOn(db, board);
  // A retry only makes sense if auto-accept is on (otherwise a failed DM is meant to stay
  // pending forever, same as before) and there is a chat to retry the DM in.
  const willRetry = autoAcceptOn && result.status === 'failed' && userChatId != null && row.dm_attempts + 1 < MAX_DM_ATTEMPTS;
  await setDmResult(db, row.id, {
    status: result.status,
    reason: result.reason,
    error: result.error,
    nextRetryAt: willRetry ? now + DM_RETRY_DELAY_MS : null,
    now: Date.now(),
  });

  // Auto-accept: right after a delivered DM, immediately when there is no private chat to DM at
  // all, or after a retry is scheduled (handled by the scheduler once retries are exhausted).
  let autoAccept = 'off';
  if (autoAcceptOn) {
    if (result.status === 'sent' || (result.status === 'skipped' && result.reason === 'no_private_chat')) {
      const outcome = await approveOrScheduleRetry({
        db, api, logger, board, chatId: joinRequest.chat.id, userId, destinationId: dest.id, row, now,
      });
      autoAccept = outcome.approved ? 'approved' : (outcome.gaveUp ? 'approve_gave_up' : 'approve_failed_will_retry');
    } else if (willRetry) {
      autoAccept = 'dm_retry_scheduled';
    } else if (result.status === 'failed') {
      // Out of retries right here (e.g. MAX_DM_ATTEMPTS reached on the very first try): approve anyway.
      const outcome = await approveOrScheduleRetry({
        db, api, logger, board, chatId: joinRequest.chat.id, userId, destinationId: dest.id, row, now,
      });
      autoAccept = outcome.approved ? 'approved_after_dm_failed' : (outcome.gaveUp ? 'approve_gave_up' : 'approve_failed_will_retry');
    }
  }

  logger.info('join request recorded', {
    board,
    destination_id: dest.id,
    chat_id: chatId,
    user_id: String(userId),
    dm_status: result.status,
    dm_reason: result.reason,
    auto_accept: autoAccept,
  });
  return { outcome: 'recorded', dm: result };
}

/**
 * Retries a welcome DM for one due `join_requests` row (see findDueRetries). Called by the
 * retry scheduler, never from handleJoinRequest directly.
 * `row` must include its destination's chat_id (findDueRetries already joins it in).
 * @returns {Promise<{outcome: 'approved' | 'approve_retry_scheduled' | 'approve_gave_up' | 'retry_scheduled'}>}
 */
export async function retryJoinRequestDm({ db, api, logger, board, dest, now = Date.now() }, row) {
  if (row.approve_pending) {
    // The welcome DM step is already done (delivered, or correctly skipped); only the
    // approve call keeps failing. Retry just that — never resend the DM.
    const outcome = await approveOrScheduleRetry({
      db, api, logger, board, chatId: dest.chat_id, userId: row.user_id, destinationId: dest.id, row, now,
    });
    return { outcome: outcome.approved ? 'approved' : (outcome.gaveUp ? 'approve_gave_up' : 'approve_retry_scheduled') };
  }

  const vars = buildTemplateVars({
    user: { first_name: row.first_name, last_name: row.last_name, username: row.username },
    chat: { title: dest.title, username: null },
  });
  // Requests recorded before the retry feature have no user_chat_id; for a private chat it equals the user id.
  const dmChatId = row.user_chat_id ?? row.user_id;
  const result = await sendWelcomeDm({
    api,
    logger,
    dest,
    vars,
    userChatId: dmChatId,
    extraMedia: await getExtraMedia(db, dest.id),
    ...(await welcomeMediaOptions(db, board, dmChatId)),
  });

  const attemptsSoFar = row.dm_attempts + 1;
  const outOfRetries = attemptsSoFar >= MAX_DM_ATTEMPTS;
  const willRetryAgain = result.status === 'failed' && !outOfRetries;

  await setDmResult(db, row.id, {
    status: result.status,
    reason: result.reason,
    error: result.error,
    nextRetryAt: willRetryAgain ? now + DM_RETRY_DELAY_MS : null,
    now: Date.now(),
  });

  if (result.status === 'sent') {
    // Same as the first-attempt path: a delivered DM makes this user broadcast-reachable.
    await upsertBotUser(db, board, { userId: row.user_id, username: row.username ?? null, now });
    const outcome = await approveOrScheduleRetry({
      db, api, logger, board, chatId: dest.chat_id, userId: row.user_id, destinationId: dest.id, row, now,
    });
    logger.info('join request DM retried', { board, destination_id: dest.id, outcome: 'dm_sent', approved: outcome.approved });
    return { outcome: outcome.approved ? 'approved' : (outcome.gaveUp ? 'approve_gave_up' : 'approve_retry_scheduled') };
  }

  if (willRetryAgain) {
    logger.info('join request DM retry failed; will retry again', { board, destination_id: dest.id, reason: result.reason });
    return { outcome: 'retry_scheduled' };
  }

  // Out of DM retries (or DM was skipped): approve anyway so the user is not stuck behind a DM Telegram will not deliver.
  const outcome = await approveOrScheduleRetry({
    db, api, logger, board, chatId: dest.chat_id, userId: row.user_id, destinationId: dest.id, row, now,
  });
  logger.info('join request DM retries exhausted', { board, destination_id: dest.id, approved: outcome.approved });
  return { outcome: outcome.approved ? 'approved' : (outcome.gaveUp ? 'approve_gave_up' : 'approve_retry_scheduled') };
}
