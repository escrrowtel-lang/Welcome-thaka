// Bug fix (migration v12): the approve call can fail even after the welcome DM step
// is done (delivered, or correctly skipped). That must retry the approve itself —
// never silently drop the request — and give up loudly after MAX_APPROVE_ATTEMPTS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, fakeApi, apiError, silentLogger, NOW } from './helpers.js';
import {
  handleJoinRequest, retryJoinRequestDm, DM_RETRY_DELAY_MS, MAX_APPROVE_ATTEMPTS,
} from '../src/services/welcome.js';
import { createDestination, getById as getDestinationById } from '../src/db/repositories/destinations.js';
import {
  findDueRetries, countBacklog, countStuckApprovals, queueStuckApprovals,
} from '../src/db/repositories/joinRequests.js';
import { setAutoAccept } from '../src/services/autoAccept.js';

const CHAT_ID = -1001000000099;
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

test('DM delivered but approve fails: request is NOT lost — it is queued for an approve-only retry', async () => {
  const { db } = await setup();
  const api = fakeApi({ approveChatJoinRequest: apiError('approveChatJoinRequest', 400, 'Bad Request: USER_ID_INVALID') });
  const out = await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest());
  assert.equal(out.dm.status, 'sent');

  // Before the fix this request would vanish: not in the DM backlog (dm_status is
  // 'sent', not 'failed'/'skipped') and no retry scheduled.
  const due = await findDueRetries(db, { now: NOW + DM_RETRY_DELAY_MS });
  assert.equal(due.length, 1, 'an approve-only retry must be queued');
  assert.equal(due[0].approve_pending, 1);
  assert.equal(due[0].approve_attempts, 1);
});

test('approve-only retry resends no DM, and succeeds once the approve call works', async () => {
  const { db, dest } = await setup();
  const failApi = fakeApi({ approveChatJoinRequest: apiError('approveChatJoinRequest', 429, 'Too Many Requests') });
  await handleJoinRequest({ db, board: 1, api: failApi, logger: silentLogger, now: NOW }, joinRequest());
  const due = await findDueRetries(db, { now: NOW + DM_RETRY_DELAY_MS });
  assert.equal(due.length, 1);

  const okApi = fakeApi();
  const destRow = await getDestinationById(db, dest.id);
  const result = await retryJoinRequestDm(
    { db, api: okApi, logger: silentLogger, board: 1, now: NOW + DM_RETRY_DELAY_MS, dest: destRow },
    due[0],
  );
  assert.equal(result.outcome, 'approved');
  assert.deepEqual(okApi.methods(), ['approveChatJoinRequest'], 'no welcome DM resent');
  assert.equal((await findDueRetries(db, { now: NOW + DM_RETRY_DELAY_MS * 10 })).length, 0);
});

test('approve keeps failing: retried up to MAX_APPROVE_ATTEMPTS, then gives up (stays queryable as stuck)', async () => {
  const { db, dest } = await setup();
  const api = fakeApi({ approveChatJoinRequest: apiError('approveChatJoinRequest', 400, 'Bad Request: chat not found') });
  await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest());
  const destRow = await getDestinationById(db, dest.id);

  // handleJoinRequest above already burned the first attempt; keep retrying through the
  // scheduler until it stops scheduling further retries (gives up).
  let t = NOW;
  let outcome = 'approve_retry_scheduled';
  let rounds = 0;
  while (outcome === 'approve_retry_scheduled') {
    t += DM_RETRY_DELAY_MS;
    const due = await findDueRetries(db, { now: t });
    assert.equal(due.length, 1, 'still queued while attempts remain');
    ({ outcome } = await retryJoinRequestDm({ db, api, logger: silentLogger, board: 1, now: t, dest: destRow }, due[0]));
    rounds += 1;
    assert.ok(rounds <= MAX_APPROVE_ATTEMPTS, 'must give up by MAX_APPROVE_ATTEMPTS, not loop forever');
  }
  assert.equal(outcome, 'approve_gave_up');
  assert.equal(rounds, MAX_APPROVE_ATTEMPTS - 1, 'handleJoinRequest used attempt 1; the loop uses the rest');

  assert.equal((await findDueRetries(db, { now: t + DM_RETRY_DELAY_MS * 10 })).length, 0, 'stops retrying after giving up');
  assert.equal(await countStuckApprovals(db, dest.id), 1, 'still visible as a stuck approval for the admin to retry manually');
});

test('panel recovery: queueStuckApprovals re-queues a request that already gave up', async () => {
  const { db, dest } = await setup();
  const api = fakeApi({ approveChatJoinRequest: apiError('approveChatJoinRequest', 400, 'Bad Request: chat not found') });
  await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest());
  const destRow = await getDestinationById(db, dest.id);

  let t = NOW;
  let outcome = 'approve_retry_scheduled';
  while (outcome === 'approve_retry_scheduled') {
    t += DM_RETRY_DELAY_MS;
    const due = await findDueRetries(db, { now: t });
    ({ outcome } = await retryJoinRequestDm({ db, api, logger: silentLogger, board: 1, now: t, dest: destRow }, due[0]));
  }
  assert.equal(await countStuckApprovals(db, dest.id), 1);

  const queued = await queueStuckApprovals(db, dest.id, { now: t + 1 });
  assert.equal(queued, 1);
  const due = await findDueRetries(db, { now: t + 1 });
  assert.equal(due.length, 1);
  assert.equal(due[0].approve_attempts, 0, 'attempt counter resets on a manual retry');

  const okApi = fakeApi();
  const retried = await retryJoinRequestDm({ db, api: okApi, logger: silentLogger, board: 1, now: t + 1, dest: destRow }, due[0]);
  assert.equal(retried.outcome, 'approved');
  assert.equal(await countStuckApprovals(db, dest.id), 0);
});

test('a skipped-no-private-chat request whose approve fails also gets queued, not dropped', async () => {
  const { db, dest } = await setup();
  const api = fakeApi({ approveChatJoinRequest: apiError('approveChatJoinRequest', 400, 'Bad Request: USER_ID_INVALID') });
  const out = await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest({ user_chat_id: null }));
  assert.equal(out.dm.status, 'skipped');
  assert.equal(out.dm.reason, 'no_private_chat');
  assert.equal(await countBacklog(db, dest.id), 0, 'skipped-but-queued is not DM backlog');
  assert.equal(await countStuckApprovals(db, dest.id), 0, 'not "stuck" either — a retry is already scheduled');
  assert.equal((await findDueRetries(db, { now: NOW + DM_RETRY_DELAY_MS })).length, 1);
});
