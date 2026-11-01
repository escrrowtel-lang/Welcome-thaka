// Input validation for admin-entered values. Everything an admin types is
// treated as untrusted text: it is length-limited, normalised, and sent to
// Telegram as plain text (no parse_mode), so it cannot inject markup.

/** An error whose message is safe to show the admin verbatim. */
export class UserInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserInputError';
  }
}

export const LIMITS = Object.freeze({
  WELCOME_TEXT: 1000, // sent as a photo caption when an image is set (Telegram caption cap is 1024)
  BROADCAST_TEXT: 4096,
  BROADCAST_CAPTION: 1024,
  BUTTON_LABEL: 40,
  URL: 2048,
});

/** True only for absolute https URLs with a real host and no embedded credentials. */
export function isSafeHttpsUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > LIMITS.URL) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'https:'
    && url.hostname.includes('.')
    && url.username === ''
    && url.password === '';
}

/** Returns a cleaned button label, or null if the input is empty. */
export function normalizeButtonLabel(value) {
  const cleaned = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (cleaned === '') return null;
  return cleaned.slice(0, LIMITS.BUTTON_LABEL);
}

/** Returns trimmed text within the limit, or throws a user-facing error. */
export function validateText(value, max, label) {
  const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (text === '') throw new UserInputError(`${label} cannot be empty.`);
  if (text.length > max) {
    throw new UserInputError(`${label} must be ${max} characters or fewer (yours is ${text.length}).`);
  }
  return text;
}

/**
 * Accepts "-1001234567890" or "@channelname". Returns null for anything else.
 * @returns {{kind: 'id' | 'username', value: string} | null}
 */
export function parseChatReference(input) {
  const value = String(input ?? '').trim();
  if (/^-?\d{5,20}$/.test(value)) return { kind: 'id', value };
  if (/^@[A-Za-z][A-Za-z0-9_]{4,31}$/.test(value)) return { kind: 'username', value: value.slice(1) };
  return null;
}

export function truncate(value, max) {
  const s = String(value ?? '');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
