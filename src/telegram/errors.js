// Maps Telegram/network failures to stable categories that are stored with
// delivery results and shown to the admin. Patterns follow the descriptions
// Telegram returns; unknown descriptions fall back to "api_error".

import { TelegramApiError, TelegramNetworkError } from './client.js';

export const DELIVERY_REASONS = Object.freeze({
  DELIVERED: 'delivered',
  BLOCKED: 'blocked',
  CHAT_UNAVAILABLE: 'chat_unavailable',
  RATE_LIMITED: 'rate_limited',
  BAD_MEDIA: 'bad_media',
  BAD_REQUEST: 'bad_request',
  NETWORK: 'network',
  API_ERROR: 'api_error',
});

/**
 * @param {unknown} err
 * @returns {{reason: string, message: string, retryAfter: number | null, permanent: boolean}}
 */
export function classifyError(err) {
  if (err instanceof TelegramNetworkError) {
    return { reason: DELIVERY_REASONS.NETWORK, message: err.message, retryAfter: null, permanent: false };
  }
  if (!(err instanceof TelegramApiError)) {
    return { reason: DELIVERY_REASONS.API_ERROR, message: 'unexpected error', retryAfter: null, permanent: false };
  }

  const desc = (err.description || '').toLowerCase();
  const base = { message: err.message, retryAfter: err.retryAfter };

  if (err.code === 429) {
    return { ...base, reason: DELIVERY_REASONS.RATE_LIMITED, permanent: false };
  }
  if (err.code === 403 || /bot was blocked|user is deactivated|bot can't initiate|can't initiate conversation|kicked from|not enough rights/.test(desc)) {
    return { ...base, reason: DELIVERY_REASONS.BLOCKED, permanent: true };
  }
  if (/chat not found|chat_id is empty|peer_id_invalid|group chat was upgraded/.test(desc)) {
    return { ...base, reason: DELIVERY_REASONS.CHAT_UNAVAILABLE, permanent: true };
  }
  if (/wrong file identifier|failed to get http url|wrong type of the web page|photo_invalid_dimensions|wrong remote file/.test(desc)) {
    return { ...base, reason: DELIVERY_REASONS.BAD_MEDIA, permanent: true };
  }
  if (err.code === 400) {
    return { ...base, reason: DELIVERY_REASONS.BAD_REQUEST, permanent: true };
  }
  return { ...base, reason: DELIVERY_REASONS.API_ERROR, permanent: false };
}
