// The admin-panel button that retries requests whose welcome DM went through
// (or was correctly skipped) but the approve call itself kept failing and the
// automatic approve-retry gave up (migration v12).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, fakeApi, testConfig, silentLogger, ADMIN_ID, NOW } from './helpers.js';
import { createApp } from '../src/app.js';
import { createDestination } from '../src/db/repositories/destinations.js';
import { handleJoinRequest, MAX_APPROVE_ATTEMPTS, DM_RETRY_DELAY_MS } from '../src/services/welcome.js';
import { countStuckApprovals, findDueRetries } from '../src/db/repositories/joinRequests.js';
import { createJoinRequestRetryScheduler } from '../src/services/joinRequestRetryScheduler.js';
import { TelegramApiError } from '../src/telegram/client.js';
import { setAutoAccept } from '../src/services/autoAccept.js';

let updateId = 80000;
const cb = (data) => ({
  update_id: ++updateId,
  callback_query: {
    id: `q${updateId}`, from: { id: Number(ADMIN_ID), is_bot: false, first_name: 'A' },
    message: { message_id: 1, date: 1, chat: { id: Number(ADMIN_ID), type: 'private' } },
    data,
  },
});
const sent = (api) => api.calls.filter((c) => c.method === 'sendMessage').map((c) => c.params);

function apiFailingApprove() {
  return fakeApi({
    approveChatJoinRequest: () => { throw new TelegramApiError('approveChatJoinRequest', 400, 'Bad Request: chat not found'); },
  });
}

/** Creates a request whose DM goes through but the approve keeps failing, and drives
 *  the retry scheduler forward until it gives up (so it shows up as "stuck"). */
async function makeGivenUpRequest(db, api, destChatId, userId) {
  await handleJoinRequest({ db, api, logger: silentLogger, board: 1, now: NOW }, {
    chat: { id: destChatId, type: 'supergroup', title: 'Room' },
    from: { id: userId, is_bot: false, first_name: 'Pat' },
    date: Math.floor(NOW / 1000),
    user_chat_id: userId,
  });
  let t = NOW;
  for (let i = 0; i < MAX_APPROVE_ATTEMPTS; i += 1) {
    t += DM_RETRY_DELAY_MS;
    const scheduler = createJoinRequestRetryScheduler({ db, logger: silentLogger, now: () => t, botManager: { apiForBoard: () => api } });
    await scheduler.tick();
  }
}

test('stuck-approval button: shows the count, confirms, then queues an approve retry', async () => {
  const db = await memoryDb();
  const dest = await createDestination(db, 1, { chatId: '-100780', title: 'Room', maxDestinations: 5 });
  await setAutoAccept(db, 1, true);
  const api = apiFailingApprove();
  await makeGivenUpRequest(db, api, -100780, 8001);
  assert.equal(await countStuckApprovals(db, dest.id), 1);

  const app = createApp({
    config: testConfig(), db, api, logger: silentLogger, botInfo: { id: 999, username: 'b' },
    now: () => NOW, sleep: async () => {},
  });
  app.auth.unlock(ADMIN_ID);

  await app.handleBoardUpdate(1, cb(`d:${dest.id}:stuckapprove`));
  assert.match(sent(api).at(-1).text, /1 request\(s\) here got the welcome DM/);

  await app.handleBoardUpdate(1, cb(`d:${dest.id}:stuckapproveok`));
  assert.match(sent(api).at(-1).text, /Queued 1 request/);

  const due = await findDueRetries(db, { now: NOW + MAX_APPROVE_ATTEMPTS * DM_RETRY_DELAY_MS });
  assert.equal(due.length, 1);
});

test('stuck-approval button: nothing to queue says so', async () => {
  const db = await memoryDb();
  const dest = await createDestination(db, 1, { chatId: '-100781', title: 'Room', maxDestinations: 5 });
  const api = fakeApi();
  const app = createApp({
    config: testConfig(), db, api, logger: silentLogger, botInfo: { id: 999, username: 'b' },
    now: () => NOW, sleep: async () => {},
  });
  app.auth.unlock(ADMIN_ID);

  await app.handleBoardUpdate(1, cb(`d:${dest.id}:stuckapprove`));
  assert.match(sent(api).at(-1).text, /Nothing stuck here/);
});

test('end to end: queued stuck-approval is accepted by the scheduler once approve works', async () => {
  const db = await memoryDb();
  const dest = await createDestination(db, 1, { chatId: '-100782', title: 'Room', maxDestinations: 5 });
  await setAutoAccept(db, 1, true);
  const api = apiFailingApprove();
  await makeGivenUpRequest(db, api, -100782, 8002);

  const app = createApp({
    config: testConfig(), db, api, logger: silentLogger, botInfo: { id: 999, username: 'b' },
    now: () => NOW, sleep: async () => {},
  });
  app.auth.unlock(ADMIN_ID);
  await app.handleBoardUpdate(1, cb(`d:${dest.id}:stuckapprove`));
  await app.handleBoardUpdate(1, cb(`d:${dest.id}:stuckapproveok`));

  const okApi = fakeApi();
  const scheduler = createJoinRequestRetryScheduler({
    db, logger: silentLogger, now: () => NOW + (MAX_APPROVE_ATTEMPTS + 1) * DM_RETRY_DELAY_MS,
    botManager: { apiForBoard: () => okApi },
  });
  await scheduler.tick();

  assert.deepEqual(okApi.methods(), ['approveChatJoinRequest'], 'approve retried, no DM resent');
  assert.equal(await countStuckApprovals(db, dest.id), 0);
});
