// Shared test helpers: in-memory database, a recording fake Telegram API, and config.
import { openDb } from '../src/db/client.js';
import { migrate } from '../src/db/database.js';
import { loadConfig } from '../src/config.js';
import { silentLogger } from '../src/logger.js';
import { TelegramApiError } from '../src/telegram/client.js';

export const TOKEN = '123456789:AAFakeTokenForTestsOnly_0123456789';
export const ADMIN_ID = '424242';
// 2026-11-01 06:00 UTC == 11:30 Asia/Kolkata
export const NOW = Date.UTC(2026, 10, 1, 6, 0, 0);

export function testConfig(overrides = {}) {
  return loadConfig({
    BOT_TOKEN: TOKEN,
    ADMIN_ID,
    DATABASE_PATH: ':memory:',
    HEALTH_PORT: '0',
    ...overrides,
  });
}

export async function memoryDb() {
  const db = await openDb({ databasePath: ':memory:' });
  await migrate(db, { databasePath: null });
  return db;
}

/**
 * Fake Telegram API. `handlers` maps method names to a value, a function of
 * params, or an Error to throw. Unlisted methods return a generic result.
 */
export function fakeApi(handlers = {}) {
  const calls = [];
  return {
    calls,
    methods() {
      return calls.map((c) => c.method);
    },
    async call(method, params = {}) {
      calls.push({ method, params });
      const handler = handlers[method];
      if (handler instanceof Error) throw handler;
      if (typeof handler === 'function') return handler(params);
      if (handler !== undefined) return handler;
      return { message_id: calls.length, photo: [{ file_id: 'backup-file', file_size: 10 }] };
    },
  };
}

export function apiError(method, code, description, parameters) {
  return new TelegramApiError(method, code, description, parameters);
}

export { silentLogger };
