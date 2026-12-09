// Join-request handling: records the request as PENDING and sends a welcome DM.
//
// This module never approves, declines, or otherwise changes a join request.
// The DM says the request was received and is pending. A DM's delivery result
// is stored only after Telegram confirms the API call succeeded.

import { DELIVERY_REASONS, classifyError } from '../telegram/errors.js';
import { findActiveByChatId } from '../db/repositories/destinations.js';
import { findJoinRequest, insertJoinRequestIfNew, setDmResult } from '../db/repositories/joinRequests.js';
import { getExtraMedia } from '../db/repositories/welcomeMedia.js';
import { truncate, isSafeHttpsUrl } from './validation.js';
import { isAutoAcceptOn } from './autoAccept.js';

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
export async function sendWelcomeDm({ api, logger, dest, vars, userChatId, chatUsername = null, extraMedia = null }) {
  const payload = buildWelcomePayload(dest, vars, { chatUsername });
  const markup = payload.replyMarkup ? { reply_markup: payload.replyMarkup } : {};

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
        await api.call('sendMediaGroup', {
          chat_id: userChatId,
          media: [primary, second].map((m) => ({ type: m.type, media: m.fileId })),
        });
        await api.call('sendMessage', { chat_id: userChatId, text: truncate(payload.text, 4096), ...markup });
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
        await api.call(method, {
          chat_id: userChatId,
          [field]: primary.fileId,
          caption: truncate(payload.text, 1024),
          ...markup,
        });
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

  const inserted = await insertJoinRequestIfNew(db, board, {
    destinationId: dest.id,
    userId,
    username: joinRequest.from?.username ?? null,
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
    userChatId: joinRequest.user_chat_id ?? null,
    extraMedia: await getExtraMedia(db, dest.id),
    chatUsername: joinRequest.chat?.username ?? null,
  });

  const row = await findJoinRequest(db, { destinationId: dest.id, userId, requestedAt });
  await setDmResult(db, row.id, {
    status: result.status,
    reason: result.reason,
    error: result.error,
    now: Date.now(),
  });

  // Auto-accept: only after the welcome DM was delivered. If the DM failed, the request stays pending.
  let autoAccept = 'off';
  if (await isAutoAcceptOn(db, board)) {
    if (result.status === 'sent') {
      const approved = await approveAfterDm({ api, logger, board, joinRequest, destinationId: dest.id });
      autoAccept = approved ? 'approved' : 'approve_failed';
    } else {
      autoAccept = 'skipped_dm_failed';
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
