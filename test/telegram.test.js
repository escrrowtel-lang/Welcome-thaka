import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TelegramClient, TelegramApiError, TelegramNetworkError } from '../src/telegram/client.js';
import { classifyError, DELIVERY_REASONS } from '../src/telegram/errors.js';
import { redact } from '../src/logger.js';
import { TOKEN } from './helpers.js';

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('client returns result on success and calls the right URL', async () => {
  let seenUrl = null;
  const client = new TelegramClient({
    token: TOKEN,
    fetchImpl: async (url) => {
      seenUrl = url;
      return jsonResponse({ ok: true, result: { id: 7 } });
    },
  });
  const result = await client.call('getMe');
  assert.deepEqual(result, { id: 7 });
  assert.equal(seenUrl, `https://api.telegram.org/bot${TOKEN}/getMe`);
});

test('API errors become TelegramApiError with code, description and retry_after', async () => {
  const client = new TelegramClient({
    token: TOKEN,
    fetchImpl: async () => jsonResponse({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 3 } }, 429),
  });
  await assert.rejects(client.call('sendMessage'), (err) => {
    assert.ok(err instanceof TelegramApiError);
    assert.equal(err.code, 429);
    assert.equal(err.retryAfter, 3);
    return true;
  });
});

test('network errors never expose the request URL or token', async () => {
  const client = new TelegramClient({
    token: TOKEN,
    fetchImpl: async () => { throw new TypeError(`fetch failed for https://api.telegram.org/bot${TOKEN}/getMe`); },
  });
  await assert.rejects(client.call('getMe'), (err) => {
    assert.ok(err instanceof TelegramNetworkError);
    assert.ok(!err.message.includes(TOKEN));
    assert.ok(!err.message.includes('bot'));
    return true;
  });
});

test('classifyError maps Telegram descriptions to stable reasons', async () => {
  const e = (code, description) => new TelegramApiError('sendMessage', code, description);
  assert.equal(classifyError(e(403, 'Forbidden: bot was blocked by the user')).reason, DELIVERY_REASONS.BLOCKED);
  assert.equal(classifyError(e(400, 'Bad Request: chat not found')).reason, DELIVERY_REASONS.CHAT_UNAVAILABLE);
  assert.equal(classifyError(e(429, 'Too Many Requests')).reason, DELIVERY_REASONS.RATE_LIMITED);
  assert.equal(classifyError(e(400, 'Bad Request: wrong file identifier')).reason, DELIVERY_REASONS.BAD_MEDIA);
  assert.equal(classifyError(e(400, 'Bad Request: something else')).reason, DELIVERY_REASONS.BAD_REQUEST);
  assert.equal(classifyError(new TelegramNetworkError('x', 'timeout')).reason, DELIVERY_REASONS.NETWORK);
  assert.equal(classifyError(new Error('boom')).reason, DELIVERY_REASONS.API_ERROR);
});

test('logger redacts bot tokens', async () => {
  assert.equal(redact(`token is ${TOKEN} ok`), 'token is [REDACTED_TOKEN] ok');
});
