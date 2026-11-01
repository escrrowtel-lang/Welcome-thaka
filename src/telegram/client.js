// Thin Telegram Bot API client built on the global fetch (Node 20+).
// The bot token is part of the request URL, so it is never included in error
// messages produced here.

export class TelegramApiError extends Error {
  /**
   * @param {string} method
   * @param {number} code HTTP-style error code returned by Telegram
   * @param {string} description
   * @param {{retry_after?: number, migrate_to_chat_id?: number}} [parameters]
   */
  constructor(method, code, description, parameters = {}) {
    super(`${method} failed (${code}): ${description}`);
    this.name = 'TelegramApiError';
    this.method = method;
    this.code = code;
    this.description = description;
    this.retryAfter = parameters.retry_after ?? null;
  }
}

export class TelegramNetworkError extends Error {
  constructor(method, reason) {
    super(`${method} network error: ${reason}`);
    this.name = 'TelegramNetworkError';
    this.method = method;
  }
}

export class TelegramClient {
  /**
   * @param {object} opts
   * @param {string} opts.token
   * @param {typeof fetch} [opts.fetchImpl]
   * @param {string} [opts.baseUrl]
   * @param {number} [opts.timeoutMs]
   */
  constructor({ token, fetchImpl = globalThis.fetch, baseUrl = 'https://api.telegram.org', timeoutMs = 30000 }) {
    if (!token) throw new Error('TelegramClient requires a token');
    this.token = token;
    this.fetch = fetchImpl;
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
  }

  /**
   * Calls a Bot API method and returns its `result`.
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {{timeoutMs?: number, signal?: AbortSignal}} [options]
   */
  async call(method, params = {}, options = {}) {
    const url = `${this.baseUrl}/bot${this.token}/${method}`;
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (options.signal) signals.push(options.signal);

    let response;
    try {
      response = await this.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.any(signals),
      });
    } catch (err) {
      // Do not propagate err.message: it may contain request details.
      throw new TelegramNetworkError(method, err?.name === 'TimeoutError' ? 'timeout' : 'request failed');
    }

    let data;
    try {
      data = await response.json();
    } catch {
      throw new TelegramApiError(method, response.status, 'invalid JSON response');
    }

    if (!data || data.ok !== true) {
      throw new TelegramApiError(
        method,
        data?.error_code ?? response.status,
        data?.description ?? 'unknown error',
        data?.parameters,
      );
    }
    return data.result;
  }
}
