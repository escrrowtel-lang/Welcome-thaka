// The admin-panel button that retries the welcome DM for a destination's existing
// backlog (requests whose DM never got through) and accepts them once retried.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, fakeApi, testConfig, silentLogger, ADMIN_ID, NOW } from './helpers.js';
import { createApp } from '../src/app.js';
import { createDestination } from '../src/db/repositories/destinations.js';
import { handleJoinRequest } from '../src/services/welcome.js';
import { countBacklog, findDueRetries } from '../src/db/repositories/joinRequests.js';
import { createJoinRequestRetryScheduler } from '../src/services/joinRequestRetryScheduler.js';
import { TelegramApiError } from '../src/telegram/client.js';

let updateId = 70000;
const cb = (data) => ({
  update_id: ++updateId,
  callback_query: {
    id: `q${updateId}`, from: { id: Number(ADMIN_ID), is_bot: false, first_name: 'A' },
    message: { message_id: 1, date: 1, chat: { id: Number(ADMIN_ID), type: 'private' } },
    data,
  },
});
const sent = (api) => api.calls.filter((c) => c.method === 'sendMessage').map((c) => c.params);

/** sendMessage fails only for the given user chat id (the DM target); the admin's own chat still works. */
function apiFailingDmTo(userChatId) {
  return fakeApi({
    sendMessage: (params) => {
      if (String(params.chat_id) === String(userChatId)) {
        throw new TelegramApiError('sendMessage', 400, 'Bad Request: chat not found');
      }
      return { message_id: 1 };
    },
  });
}

async function makeBacklogRequest(db, api, destChatId, userId) {
  // A join request whose welcome DM failed, left pending (not scheduled for automatic
  // retry, since auto-accept is off by default).
  await handleJoinRequest({ db, api, logger: silentLogger, board: 1, now: NOW }, {
    chat: { id: destChatId, type: 'supergroup', title: 'Room' },
    from: { id: userId, is_bot: false, first_name: 'Pat' },
    date: Math.floor(NOW / 1000),
    user_chat_id: userId,
  });
}

test('backlog button: shows the count, asks to confirm, then queues an immediate retry', async () => {
  const db = await memoryDb();
  const dest = await createDestination(db, 1, { chatId: '-100770', title: 'Room', maxDestinations: 5 });
  const api = apiFailingDmTo(7001);
  await makeBacklogRequest(db, api, -100770, 7001);
  assert.equal(await countBacklog(db, dest.id), 1);

  const app = createApp({
    config: testConfig(), db, api, logger: silentLogger, botInfo: { id: 999, username: 'b' },
    now: () => NOW, sleep: async () => {},
  });
  app.auth.unlock(ADMIN_ID);

  await app.handleBoardUpdate(1, cb(`d:${dest.id}:backlog`));
  assert.match(sent(api).at(-1).text, /1 old request/);

  await app.handleBoardUpdate(1, cb(`d:${dest.id}:backlogok`));
  assert.match(sent(api).at(-1).text, /Queued 1 request/);

  const due = await findDueRetries(db, { now: NOW });
  assert.equal(due.length, 1, 'queued immediately, due right away');
});

test('backlog button: nothing to queue says so without touching anything', async () => {
  const db = await memoryDb();
  const dest = await createDestination(db, 1, { chatId: '-100771', title: 'Room', maxDestinations: 5 });
  const api = fakeApi();
  const app = createApp({
    config: testConfig(), db, api, logger: silentLogger, botInfo: { id: 999, username: 'b' },
    now: () => NOW, sleep: async () => {},
  });
  app.auth.unlock(ADMIN_ID);

  await app.handleBoardUpdate(1, cb(`d:${dest.id}:backlog`));
  assert.match(sent(api).at(-1).text, /No pending backlog/);
});

test('end to end: queued backlog is retried then auto-accepted by the scheduler, even with auto-accept off', async () => {
  const db = await memoryDb();
  const dest = await createDestination(db, 1, { chatId: '-100772', title: 'Room', maxDestinations: 5 });
  const api = apiFailingDmTo(7002);
  await makeBacklogRequest(db, api, -100772, 7002);

  const app = createApp({
    config: testConfig(), db, api, logger: silentLogger, botInfo: { id: 999, username: 'b' },
    now: () => NOW, sleep: async () => {},
  });
  app.auth.unlock(ADMIN_ID);
  await app.handleBoardUpdate(1, cb(`d:${dest.id}:backlog`));
  await app.handleBoardUpdate(1, cb(`d:${dest.id}:backlogok`));

  // The retry succeeds this time; the scheduler should pick the due row up and
  // approve the request even though auto-accept was never turned on.
  const okApi = fakeApi();
  const scheduler = createJoinRequestRetryScheduler({
    db, logger: silentLogger, now: () => NOW,
    botManager: { apiForBoard: () => okApi },
  });
  await scheduler.tick();

  assert.ok(okApi.methods().includes('approveChatJoinRequest'), 'backlog request gets accepted');
  assert.equal(await countBacklog(db, dest.id), 0);
});
