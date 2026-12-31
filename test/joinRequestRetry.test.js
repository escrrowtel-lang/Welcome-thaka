// DM retry + "approve anyway once retries are exhausted" (migration v10).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, fakeApi, apiError, silentLogger, NOW } from './helpers.js';
import { handleJoinRequest, retryJoinRequestDm, DM_RETRY_DELAY_MS, MAX_DM_ATTEMPTS } from '../src/services/welcome.js';
import { createDestination, updateDestination, getById as getDestinationById } from '../src/db/repositories/destinations.js';
import { findDueRetries, countBacklog, queueExistingFailedRetries } from '../src/db/repositories/joinRequests.js';
import { countRecipients } from '../src/db/repositories/users.js';
import { setAutoAccept } from '../src/services/autoAccept.js';
import { createJoinRequestRetryScheduler } from '../src/services/joinRequestRetryScheduler.js';

const CHAT_ID = -1001000000001;
const reqDate = Math.floor(NOW / 1000);

async function setup() {
  const db = await memoryDb();
  const dest = await createDestination(db, 1, { chatId: String(CHAT_ID), title: 'Dev Club', maxDestinations: 5 });
  await setAutoAccept(db, 1, true);
  return { db, dest };
}

const joinRequest = (overrides = {}) => ({
  chat: { id: CHAT_ID, title: 'Dev Club', type: 'supergroup' },
  from: { id: 555, first_name: 'Ada', username: 'ada' },
  user_chat_id: 555,
  date: reqDate,
  ...overrides,
});

test('a failed DM with auto-accept on schedules a retry instead of approving immediately', async () => {
  const { db } = await setup();
  const api = fakeApi({ sendMessage: apiError('sendMessage', 400, 'Bad Request: chat not found') });
  const out = await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest());
  assert.equal(out.dm.status, 'failed');
  assert.ok(!api.methods().includes('approveChatJoinRequest'), 'no approve on the first failure');
  const due = await findDueRetries(db, { now: NOW + DM_RETRY_DELAY_MS });
  assert.equal(due.length, 1);
  assert.equal(due[0].next_retry_at, NOW + DM_RETRY_DELAY_MS);
  assert.equal(due[0].dm_attempts, 1);
});

test('no private chat: approved immediately (nothing to retry)', async () => {
  const { db } = await setup();
  const api = fakeApi();
  const out = await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest({ user_chat_id: null }));
  assert.equal(out.dm.status, 'skipped');
  assert.ok(api.methods().includes('approveChatJoinRequest'), 'approved right away');
});

test('retryJoinRequestDm: DM succeeds on retry, request is approved', async () => {
  const { db, dest } = await setup();
  const failApi = fakeApi({ sendMessage: apiError('sendMessage', 400, 'Bad Request: chat not found') });
  await handleJoinRequest({ db, board: 1, api: failApi, logger: silentLogger, now: NOW }, joinRequest());
  const due = await findDueRetries(db, { now: NOW + DM_RETRY_DELAY_MS });
  assert.equal(due.length, 1);

  const okApi = fakeApi();
  const destRow = await getDestinationById(db, dest.id);
  const result = await retryJoinRequestDm({ db, api: okApi, logger: silentLogger, board: 1, now: NOW + DM_RETRY_DELAY_MS, dest: destRow }, due[0]);
  assert.equal(result.outcome, 'approved');
  assert.deepEqual(okApi.methods(), ['sendMessage', 'approveChatJoinRequest']);
  assert.equal((await findDueRetries(db, { now: NOW + 10 * DM_RETRY_DELAY_MS })).length, 0, 'no further retry scheduled');
  assert.equal(await countRecipients(db, 1), 1, 'DM delivered on retry makes the user broadcast-reachable');
});

test('retryJoinRequestDm: DM fails again and attempts are exhausted, approved anyway', async () => {
  const { db, dest } = await setup();
  const failApi = fakeApi({ sendMessage: apiError('sendMessage', 400, 'Bad Request: chat not found') });
  await handleJoinRequest({ db, board: 1, api: failApi, logger: silentLogger, now: NOW }, joinRequest());
  const due = await findDueRetries(db, { now: NOW + DM_RETRY_DELAY_MS });
  assert.equal(due[0].dm_attempts, 1);
  assert.ok(due[0].dm_attempts + 1 >= MAX_DM_ATTEMPTS, 'this test assumes MAX_DM_ATTEMPTS is 2');

  const destRow = await getDestinationById(db, dest.id);
  const result = await retryJoinRequestDm({ db, api: failApi, logger: silentLogger, board: 1, now: NOW + DM_RETRY_DELAY_MS, dest: destRow }, due[0]);
  assert.equal(result.outcome, 'approved');
  assert.ok(failApi.methods().includes('approveChatJoinRequest'), 'approved despite the DM never being delivered');
  assert.equal((await findDueRetries(db, { now: NOW + 10 * DM_RETRY_DELAY_MS })).length, 0, 'retries stop once exhausted');
});

test('backlog: existing failed requests can be queued for an immediate retry', async () => {
  const { db, dest } = await setup();
  const failApi = fakeApi({ sendMessage: apiError('sendMessage', 400, 'Bad Request: chat not found') });
  await handleJoinRequest({ db, board: 1, api: failApi, logger: silentLogger, now: NOW }, joinRequest());
  // Simulate a request recorded before this feature existed: no retry scheduled.
  await db.run('UPDATE join_requests SET next_retry_at = NULL WHERE destination_id = ?', [dest.id]);
  assert.equal(await countBacklog(db, dest.id), 1);

  const queued = await queueExistingFailedRetries(db, dest.id, { now: NOW + 5 * DM_RETRY_DELAY_MS });
  assert.equal(queued, 1);
  const due = await findDueRetries(db, { now: NOW + 5 * DM_RETRY_DELAY_MS });
  assert.equal(due.length, 1);
});

test('scheduler tick retries a due request through the board\'s running bot', async () => {
  const { db, dest } = await setup();
  const failApi = fakeApi({ sendMessage: apiError('sendMessage', 400, 'Bad Request: chat not found') });
  await handleJoinRequest({ db, board: 1, api: failApi, logger: silentLogger, now: NOW }, joinRequest());

  const okApi = fakeApi();
  let clock = NOW + DM_RETRY_DELAY_MS;
  const scheduler = createJoinRequestRetryScheduler({
    db, logger: silentLogger, now: () => clock, botManager: { apiForBoard: (board) => (board === 1 ? okApi : null) },
  });
  await scheduler.tick();
  assert.ok(okApi.methods().includes('sendMessage'), 'retry was sent through the board bot');
  assert.ok(okApi.methods().includes('approveChatJoinRequest'));
});

test('scheduler tick skips a request whose board bot is not running', async () => {
  const { db } = await setup();
  const failApi = fakeApi({ sendMessage: apiError('sendMessage', 400, 'Bad Request: chat not found') });
  await handleJoinRequest({ db, board: 1, api: failApi, logger: silentLogger, now: NOW }, joinRequest());

  const clock = NOW + DM_RETRY_DELAY_MS;
  const scheduler = createJoinRequestRetryScheduler({ db, logger: silentLogger, now: () => clock, botManager: { apiForBoard: () => null } });
  await scheduler.tick();
  // Still due: nothing processed it.
  assert.equal((await findDueRetries(db, { now: clock })).length, 1);
});
