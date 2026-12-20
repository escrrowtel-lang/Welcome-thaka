import test from 'node:test';
import assert from 'node:assert/strict';
import { migrate } from '../src/db/database.js';
import { openDb } from '../src/db/client.js';
import { isMediaProtectOn, setMediaProtect, welcomeMediaOptions, MEDIA_DELETE_AFTER_MS } from '../src/services/mediaProtect.js';
import { dueDeletes } from '../src/db/repositories/scheduledDeletes.js';
import { createScheduledDeleteScheduler } from '../src/services/scheduledDeleteScheduler.js';
import { TelegramApiError, TelegramNetworkError } from '../src/telegram/client.js';

async function freshDb() {
  const db = await openDb({ databasePath: ':memory:' });
  await migrate(db, { databasePath: null });
  return db;
}

test('media protect is off by default', async () => {
  const db = await freshDb();
  assert.equal(await isMediaProtectOn(db, 1), false);
});

test('off: welcomeMediaOptions returns no options, DM unchanged', async () => {
  const db = await freshDb();
  const opts = await welcomeMediaOptions(db, 1, '555');
  assert.deepEqual(opts, {});
});

test('off: no chatId returns no options even if the toggle is on', async () => {
  const db = await freshDb();
  await setMediaProtect(db, 1, true);
  const opts = await welcomeMediaOptions(db, 1, null);
  assert.deepEqual(opts, {});
});

test('on: welcomeMediaOptions returns protect + onMedia, and onMedia schedules a delete', async () => {
  const db = await freshDb();
  await setMediaProtect(db, 1, true);
  assert.equal(await isMediaProtectOn(db, 1), true);

  const now = 1_000_000;
  const opts = await welcomeMediaOptions(db, 1, '555', { now: () => now });
  assert.equal(opts.protect, true);
  assert.equal(typeof opts.onMedia, 'function');

  await opts.onMedia(42);
  const due = await dueDeletes(db, { now: now + MEDIA_DELETE_AFTER_MS + 1, limit: 10 });
  assert.equal(due.length, 1);
  assert.equal(due[0].board_no, 1);
  assert.equal(due[0].chat_id, '555');
  assert.equal(due[0].message_id, 42);

  const notYetDue = await dueDeletes(db, { now: now + 1000, limit: 10 });
  assert.equal(notYetDue.length, 0);
});

test('toggle flips and persists per board', async () => {
  const db = await freshDb();
  assert.equal(await isMediaProtectOn(db, 1), false);
  await setMediaProtect(db, 1, true);
  assert.equal(await isMediaProtectOn(db, 1), true);
  assert.equal(await isMediaProtectOn(db, 2), false);
  await setMediaProtect(db, 1, false);
  assert.equal(await isMediaProtectOn(db, 1), false);
});

test('scheduler deletes due rows through the right board api and removes them', async () => {
  const db = await freshDb();
  await setMediaProtect(db, 1, true);
  const now = 1_000_000;
  const opts = await welcomeMediaOptions(db, 1, '555', { now: () => now });
  await opts.onMedia(42);

  const deleted = [];
  const api = { call: async (method, params) => { deleted.push(params); } };
  const botManager = { apiForBoard: () => api };
  const logger = { info() {}, warn() {}, error() {} };

  const scheduler = createScheduledDeleteScheduler({
    db, logger, botManager, now: () => now + MEDIA_DELETE_AFTER_MS + 1,
  });
  await scheduler.tick();

  assert.deepEqual(deleted, [{ chat_id: '555', message_id: 42 }]);
  const stillDue = await dueDeletes(db, { now: now + MEDIA_DELETE_AFTER_MS + 1, limit: 10 });
  assert.equal(stillDue.length, 0);
});

test('scheduler skips a row whose board bot is not currently running', async () => {
  const db = await freshDb();
  await setMediaProtect(db, 1, true);
  const now = 1_000_000;
  const opts = await welcomeMediaOptions(db, 1, '555', { now: () => now });
  await opts.onMedia(42);

  const botManager = { apiForBoard: () => null };
  const logger = { info() {}, warn() {}, error() {} };
  const scheduler = createScheduledDeleteScheduler({
    db, logger, botManager, now: () => now + MEDIA_DELETE_AFTER_MS + 1,
  });
  await scheduler.tick();

  const stillDue = await dueDeletes(db, { now: now + MEDIA_DELETE_AFTER_MS + 1, limit: 10 });
  assert.equal(stillDue.length, 1, 'row should remain queued for a later tick');
});

test('scheduler stops the batch (keeps the rest queued) on a rate-limit error', async () => {
  const db = await freshDb();
  await setMediaProtect(db, 1, true);
  const now = 1_000_000;
  const opts1 = await welcomeMediaOptions(db, 1, '555', { now: () => now });
  await opts1.onMedia(42);
  const opts2 = await welcomeMediaOptions(db, 1, '556', { now: () => now });
  await opts2.onMedia(43);

  const api = {
    call: async () => {
      throw new TelegramApiError('deleteMessage', 429, 'Too Many Requests: retry after 5', { retry_after: 5 });
    },
  };
  const botManager = { apiForBoard: () => api };
  const logger = { info() {}, warn() {}, error() {} };
  const scheduler = createScheduledDeleteScheduler({
    db, logger, botManager, now: () => now + MEDIA_DELETE_AFTER_MS + 1,
  });
  await scheduler.tick();

  const stillDue = await dueDeletes(db, { now: now + MEDIA_DELETE_AFTER_MS + 1, limit: 10 });
  assert.equal(stillDue.length, 2, 'rate limit breaks the batch; both rows stay queued for next tick');
});

test('scheduler drops a row on a permanent error (message already gone)', async () => {
  const db = await freshDb();
  await setMediaProtect(db, 1, true);
  const now = 1_000_000;
  const opts = await welcomeMediaOptions(db, 1, '555', { now: () => now });
  await opts.onMedia(42);

  const api = {
    call: async () => {
      throw new TelegramApiError('deleteMessage', 400, 'message to delete not found');
    },
  };
  const botManager = { apiForBoard: () => api };
  const logger = { info() {}, warn() {}, error() {} };
  const scheduler = createScheduledDeleteScheduler({
    db, logger, botManager, now: () => now + MEDIA_DELETE_AFTER_MS + 1,
  });
  await scheduler.tick();

  const stillDue = await dueDeletes(db, { now: now + MEDIA_DELETE_AFTER_MS + 1, limit: 10 });
  assert.equal(stillDue.length, 0, 'a permanent failure is dropped, not retried forever');
});

test('scheduler keeps a row on a network error', async () => {
  const db = await freshDb();
  await setMediaProtect(db, 1, true);
  const now = 1_000_000;
  const opts = await welcomeMediaOptions(db, 1, '555', { now: () => now });
  await opts.onMedia(42);

  const api = { call: async () => { throw new TelegramNetworkError('deleteMessage', 'ETIMEDOUT'); } };
  const botManager = { apiForBoard: () => api };
  const logger = { info() {}, warn() {}, error() {} };
  const scheduler = createScheduledDeleteScheduler({
    db, logger, botManager, now: () => now + MEDIA_DELETE_AFTER_MS + 1,
  });
  await scheduler.tick();

  const stillDue = await dueDeletes(db, { now: now + MEDIA_DELETE_AFTER_MS + 1, limit: 10 });
  assert.equal(stillDue.length, 1, 'network error keeps the row queued');
});
