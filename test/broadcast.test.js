import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, fakeApi, apiError, silentLogger, NOW } from './helpers.js';
import { BroadcastRunner } from '../src/services/broadcast.js';
import { createBroadcastDraft, getBroadcast, markInterruptedBroadcasts, cancelDraft } from '../src/db/repositories/broadcasts.js';
import { upsertBotUser } from '../src/db/repositories/users.js';

const noSleep = async () => {};

async function seedUsers(db, ids) {
  for (const id of ids) await upsertBotUser(db, 1, { userId: id, username: `u${id}`, now: NOW });
}

test('only users who messaged the bot are recipients; counts are real', async () => {
  const db = await memoryDb();
  await seedUsers(db, [1, 2, 3]);
  const draft = await createBroadcastDraft(db, 1, { adminId: 9, kind: 'text', text: 'Hello', now: NOW });
  const api = fakeApi({
    sendMessage: (p) => {
      if (String(p.chat_id) === '2') throw apiError('sendMessage', 403, 'Forbidden: bot was blocked by the user');
      return { message_id: 1 };
    },
  });
  const runner = new BroadcastRunner({ board: 1, db, api, logger: silentLogger, perSecond: 30, sleep: noSleep, now: () => NOW });
  const started = await runner.start(draft.id);
  assert.equal(started.started, true);
  assert.equal(started.total, 3);
  const result = await started.promise;
  assert.equal(result.sent, 2);
  assert.equal(result.failed, 1);
  assert.equal((await getBroadcast(db, draft.id)).status, 'completed');
  assert.equal((await getBroadcast(db, draft.id)).sent, 2);
  // The blocked user is marked and excluded from future broadcasts.
  assert.equal(db.raw.prepare("SELECT blocked_at IS NOT NULL AS b FROM bot_users WHERE user_id = '2'").get().b, 1);
});

test('a duplicate confirm cannot start the same broadcast twice', async () => {
  const db = await memoryDb();
  await seedUsers(db, [1]);
  const draft = await createBroadcastDraft(db, 1, { adminId: 9, kind: 'text', text: 'Hi', now: NOW });
  const api = fakeApi();
  const runner = new BroadcastRunner({ board: 1, db, api, logger: silentLogger, perSecond: 30, sleep: noSleep, now: () => NOW });
  const first = await runner.start(draft.id);
  const second = await runner.start(draft.id);
  assert.equal(first.started, true);
  assert.equal(second.started, false);
  await first.promise;
  assert.equal(api.calls.length, 1, 'message sent once');
});

test('rate limits are retried once after the requested wait', async () => {
  const db = await memoryDb();
  await seedUsers(db, [1]);
  const draft = await createBroadcastDraft(db, 1, { adminId: 9, kind: 'text', text: 'Hi', now: NOW });
  let attempts = 0;
  const waits = [];
  const api = fakeApi({
    sendMessage: () => {
      attempts += 1;
      if (attempts === 1) throw apiError('sendMessage', 429, 'Too Many Requests', { retry_after: 2 });
      return { message_id: 1 };
    },
  });
  const runner = new BroadcastRunner({ board: 1,
    db, api, logger: silentLogger, perSecond: 30, now: () => NOW,
    sleep: async (ms) => { waits.push(ms); },
  });
  const result = await (await runner.start(draft.id)).promise;
  assert.equal(result.sent, 1);
  assert.ok(waits.includes(2500), `expected a 2.5 s wait after 429, got ${waits}`);
});

test('a broadcast is only sent to the admin-visible draft and cancel stops it', async () => {
  const db = await memoryDb();
  const draft = await createBroadcastDraft(db, 1, { adminId: 9, kind: 'text', text: 'Hi', now: NOW });
  assert.equal(await cancelDraft(db, draft.id, NOW), true);
  assert.equal(await cancelDraft(db, draft.id, NOW), false, 'already cancelled');
  const runner = new BroadcastRunner({ board: 1, db, api: fakeApi(), logger: silentLogger, perSecond: 30, sleep: noSleep, now: () => NOW });
  assert.equal((await runner.start(draft.id)).started, false, 'cancelled drafts cannot start');
  assert.equal((await getBroadcast(db, draft.id)).status, 'cancelled');
});

test('onProgress fires per batch with live totals and once more at completion', async () => {
  const db = await memoryDb();
  await seedUsers(db, [1, 2, 3]);
  const draft = await createBroadcastDraft(db, 1, { adminId: 9, kind: 'text', text: 'Hi', now: NOW });
  const api = fakeApi({
    sendMessage: (p) => {
      if (String(p.chat_id) === '2') throw apiError('sendMessage', 403, 'Forbidden: bot was blocked by the user');
      return { message_id: 1 };
    },
  });
  const ticks = [];
  const runner = new BroadcastRunner({ board: 1, db, api, logger: silentLogger, perSecond: 30, sleep: noSleep, now: () => NOW });
  const started = await runner.start(draft.id, { onProgress: (t) => ticks.push(t) });
  await started.promise;

  assert.ok(ticks.length >= 1, 'at least the final tick fired');
  const last = ticks[ticks.length - 1];
  assert.equal(last.status, 'completed');
  assert.equal(last.sent, 2);
  assert.equal(last.failed, 1);
  assert.equal(last.total, 3);
  assert.equal(last.broadcastId, draft.id);
});

test('a throwing onProgress callback never breaks delivery', async () => {
  const db = await memoryDb();
  await seedUsers(db, [1]);
  const draft = await createBroadcastDraft(db, 1, { adminId: 9, kind: 'text', text: 'Hi', now: NOW });
  const runner = new BroadcastRunner({ board: 1, db, api: fakeApi(), logger: silentLogger, perSecond: 30, sleep: noSleep, now: () => NOW });
  const started = await runner.start(draft.id, {
    onProgress: () => { throw new Error('admin chat is unreachable'); },
  });
  const result = await started.promise;
  assert.equal(result.sent, 1);
  assert.equal(result.status, 'completed');
});

test('a broadcast left sending by a restart is marked interrupted', async () => {
  const db = await memoryDb();
  const draft = await createBroadcastDraft(db, 1, { adminId: 9, kind: 'text', text: 'Hi', now: NOW });
  db.raw.prepare("UPDATE broadcasts SET status = 'sending' WHERE id = ?").run(draft.id);
  assert.equal(await markInterruptedBroadcasts(db, NOW), 1);
  assert.equal((await getBroadcast(db, draft.id)).status, 'interrupted');
});
