// Tests for the opt-in "auto-accept if DM fails" path: handleJoinRequest
// schedules a retry, retryJoinRequestDm retries once and then approves the
// request if it still cannot be delivered, and the scheduler ties it together
// across the primary bot and helper bots.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, fakeApi, apiError, silentLogger, NOW } from './helpers.js';
import { handleJoinRequest, retryJoinRequestDm, DM_RETRY_DELAY_MS, MAX_DM_ATTEMPTS } from '../src/services/welcome.js';
import { createDestination, updateDestination, getById } from '../src/db/repositories/destinations.js';
import { findDueRetries, recentJoinRequests } from '../src/db/repositories/joinRequests.js';
import { createJoinRequestRetryScheduler } from '../src/services/joinRequestRetry.js';
import { DELIVERY_REASONS } from '../src/telegram/errors.js';

const CHAT_ID = -1002000000001;
const reqDate = Math.floor(NOW / 1000);

function setup({ autoAccept = true } = {}) {
  const db = memoryDb();
  const dest = createDestination(db, { chatId: String(CHAT_ID), title: 'Dev Club', username: 'devclub', maxDestinations: 5 });
  updateDestination(db, dest.id, { auto_accept_on_dm_failure: autoAccept });
  return { db, dest: getById(db, dest.id) };
}

const joinRequest = (overrides = {}) => ({
  chat: { id: CHAT_ID, title: 'Dev Club', username: 'devclub', type: 'supergroup' },
  from: { id: 777, first_name: 'Rhea', username: 'rhea' },
  user_chat_id: 777,
  date: reqDate,
  ...overrides,
});

test('a failed DM schedules a retry only when auto-accept is on for the destination', async () => {
  const { db } = setup({ autoAccept: false });
  const api = fakeApi({ sendMessage: apiError('sendMessage', 403, 'Forbidden: bot was blocked by the user') });
  await handleJoinRequest({ db, api, logger: silentLogger, now: NOW }, joinRequest());
  assert.equal(findDueRetries(db, { before: NOW + DM_RETRY_DELAY_MS + 1 }).length, 0, 'no retry queued when the toggle is off');
});

test('a failed DM queues a retry ~30s later when auto-accept is on', async () => {
  const { db } = setup({ autoAccept: true });
  const api = fakeApi({ sendMessage: apiError('sendMessage', 403, 'Forbidden: bot was blocked by the user') });
  await handleJoinRequest({ db, api, logger: silentLogger, now: NOW }, joinRequest());
  assert.equal(findDueRetries(db, { before: NOW }).length, 0, 'not due yet');
  const due = findDueRetries(db, { before: NOW + DM_RETRY_DELAY_MS });
  assert.equal(due.length, 1);
  assert.equal(due[0].dm_attempts, 1);
  assert.equal(due[0].user_chat_id, '777');
  assert.equal(due[0].first_name, 'Rhea');
});

test('retryJoinRequestDm approves the request once attempts are used up and the DM still fails', async () => {
  const { db, dest } = setup({ autoAccept: true });
  const api = fakeApi({ sendMessage: apiError('sendMessage', 403, 'Forbidden: bot was blocked by the user') });
  await handleJoinRequest({ db, api, logger: silentLogger, now: NOW }, joinRequest());
  const row = findDueRetries(db, { before: NOW + DM_RETRY_DELAY_MS })[0];

  assert.equal(MAX_DM_ATTEMPTS, 2, 'this test assumes two attempts total');
  const outcome = await retryJoinRequestDm({ db, api, logger: silentLogger, dest, now: () => NOW + DM_RETRY_DELAY_MS }, row);

  assert.equal(outcome.outcome, 'auto_accepted');
  assert.deepEqual(api.methods(), ['sendMessage', 'sendMessage', 'approveChatJoinRequest']);
  assert.equal(api.calls[2].params.chat_id, dest.chat_id);
  assert.equal(api.calls[2].params.user_id, 777);

  const history = recentJoinRequests(db, { limit: 1 });
  assert.ok(history[0].auto_accepted_at, 'history shows the auto-accept');
  assert.equal(findDueRetries(db, { before: NOW + 10 * DM_RETRY_DELAY_MS }).length, 0, 'no further retry is queued');

  const raw = db.prepare('SELECT auto_accepted_at, dm_status, dm_attempts FROM join_requests WHERE id = ?').get(row.id);
  assert.ok(raw.auto_accepted_at, 'auto_accepted_at was recorded');
  assert.equal(raw.dm_status, 'failed', 'DM status itself still reflects reality: it was never delivered');
  assert.equal(raw.dm_attempts, 2);
});

test('retryJoinRequestDm marks the DM sent if the retry succeeds, and does not approve anything', async () => {
  const { db, dest } = setup({ autoAccept: true });
  const api = fakeApi({ sendMessage: apiError('sendMessage', 403, 'Forbidden: bot was blocked by the user') });
  await handleJoinRequest({ db, api, logger: silentLogger, now: NOW }, joinRequest());
  const row = findDueRetries(db, { before: NOW + DM_RETRY_DELAY_MS })[0];

  const api2 = fakeApi(); // now reachable
  const outcome = await retryJoinRequestDm({ db, api: api2, logger: silentLogger, dest, now: () => NOW + DM_RETRY_DELAY_MS }, row);

  assert.equal(outcome.outcome, 'sent');
  assert.deepEqual(api2.methods(), ['sendMessage']);
  const raw = db.prepare('SELECT auto_accepted_at, dm_status FROM join_requests WHERE id = ?').get(row.id);
  assert.equal(raw.dm_status, 'sent');
  assert.equal(raw.auto_accepted_at, null);
});

test('retryJoinRequestDm stops retrying (without approving) if the destination was disabled or the toggle was turned off', async () => {
  const { db, dest } = setup({ autoAccept: true });
  const api = fakeApi({ sendMessage: apiError('sendMessage', 403, 'Forbidden: bot was blocked by the user') });
  await handleJoinRequest({ db, api, logger: silentLogger, now: NOW }, joinRequest());
  const row = findDueRetries(db, { before: NOW + DM_RETRY_DELAY_MS })[0];

  updateDestination(db, dest.id, { auto_accept_on_dm_failure: false });
  const disabledDest = getById(db, dest.id);
  const outcome = await retryJoinRequestDm({ db, api, logger: silentLogger, dest: disabledDest, now: () => NOW + DM_RETRY_DELAY_MS }, row);

  assert.equal(outcome.outcome, 'stopped');
  assert.deepEqual(api.methods(), ['sendMessage'], 'no retry DM or approve call was made');
  assert.equal(findDueRetries(db, { before: NOW + 10 * DM_RETRY_DELAY_MS }).length, 0);
});

test('the scheduler drives a due retry through to auto-accept using the primary bot client', async () => {
  const { db } = setup({ autoAccept: true });
  const api = fakeApi({ sendMessage: apiError('sendMessage', 403, 'Forbidden: bot was blocked by the user') });
  await handleJoinRequest({ db, api, logger: silentLogger, now: NOW }, joinRequest());

  const clock = NOW + DM_RETRY_DELAY_MS;
  const scheduler = createJoinRequestRetryScheduler({
    db, logger: silentLogger, primaryApi: api, botManager: { apiFor: () => null }, now: () => clock,
  });
  await scheduler.tick();
  assert.deepEqual(api.methods(), ['sendMessage', 'sendMessage', 'approveChatJoinRequest']);
});

test('the scheduler uses the helper bot that originally received the request, not the primary bot', async () => {
  const { db } = setup({ autoAccept: true });
  const primaryApi = fakeApi();
  const helperApi = fakeApi({ sendMessage: apiError('sendMessage', 403, 'Forbidden: bot was blocked by the user') });
  await handleJoinRequest({ db, api: helperApi, logger: silentLogger, botKey: 'bot:9', now: NOW }, joinRequest());

  const clock = NOW + DM_RETRY_DELAY_MS;
  const scheduler = createJoinRequestRetryScheduler({
    db, logger: silentLogger, primaryApi, botManager: { apiFor: (key) => (key === 'bot:9' ? helperApi : null) }, now: () => clock,
  });
  await scheduler.tick();

  assert.deepEqual(primaryApi.methods(), [], 'the primary bot never touched this request');
  assert.deepEqual(helperApi.methods(), ['sendMessage', 'sendMessage', 'approveChatJoinRequest']);
});

test('the scheduler stops retrying (without approving) if the bot that owns the request is no longer running', async () => {
  const { db } = setup({ autoAccept: true });
  const helperApi = fakeApi({ sendMessage: apiError('sendMessage', 403, 'Forbidden: bot was blocked by the user') });
  await handleJoinRequest({ db, api: helperApi, logger: silentLogger, botKey: 'bot:9', now: NOW }, joinRequest());

  const clock = NOW + DM_RETRY_DELAY_MS;
  const scheduler = createJoinRequestRetryScheduler({
    db, logger: silentLogger, primaryApi: fakeApi(), botManager: { apiFor: () => null }, now: () => clock,
  });
  await scheduler.tick();
  assert.equal(findDueRetries(db, { before: clock + 10 * DM_RETRY_DELAY_MS }).length, 0, 'gave up rather than retrying forever');
});
