// Board isolation and the owner control bot: each board keeps its own data, the
// control bot only manages tokens, admins, password and the backup channel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, fakeApi, testConfig, silentLogger, ADMIN_ID, NOW } from './helpers.js';
import { createApp } from '../src/app.js';
import { createDestination, countActive } from '../src/db/repositories/destinations.js';
import { countRecipients } from '../src/db/repositories/users.js';
import { setStartMessage, getStartMessage } from '../src/services/startMessage.js';
import { getBackupChannel } from '../src/services/backupChannel.js';
import { listBoards } from '../src/db/repositories/bots.js';
import { addExtraAdmin } from '../src/services/admins.js';

const SECRET = 'boards-test-secret-key-0123456789abcdef';
const CONTROL = { id: 999, username: 'control_bot' };
const BOARD_TOKEN = (n) => `${300000000 + n}:AABoardToken_${n}_abcdefghijklmnopqrstuvwxyz`;
const EXTRA = '777003';

let updateId = 40000;
const msg = (from, text, chatType = 'private') => ({
  update_id: ++updateId,
  message: { message_id: updateId, date: Math.floor(NOW / 1000), chat: { id: Number(from), type: chatType },
    from: { id: Number(from), is_bot: false, first_name: 'Pat' }, text },
});
const cb = (from, data) => ({
  update_id: ++updateId,
  callback_query: { id: `c${updateId}`, from: { id: Number(from), is_bot: false, first_name: 'Pat' },
    message: { message_id: 1, date: 0, chat: { id: Number(from), type: 'private' } }, data },
});
const texts = (api) => api.calls.filter((c) => c.method === 'sendMessage').map((c) => c.params.text ?? '');

async function build({ identities = {} } = {}) {
  const db = await memoryDb();
  const api = fakeApi({ getChat: () => ({ id: -1005, type: 'supergroup', title: 'Dev', username: 'dev' }),
    getChatMember: () => ({ status: 'administrator', can_invite_users: true }) });
  const clientFactory = (token) => fakeApi({
    getMe: () => {
      if (!identities[token]) throw new Error('unknown token in test');
      return identities[token];
    },
    getUpdates: [],
    deleteWebhook: true,
  });
  const app = createApp({
    config: testConfig({ BOT_SECRET_KEY: SECRET }), db, api, logger: silentLogger, botInfo: CONTROL,
    now: () => NOW, sleep: async () => {}, clientFactory,
  });
  await addExtraAdmin(db, { ownerId: ADMIN_ID, userId: EXTRA });
  app.auth.unlock(ADMIN_ID);
  app.auth.unlock(EXTRA);
  return { db, api, app };
}

test('a destination added to board 1 is invisible to board 2', async () => {
  const { db, api, app } = await build();
  await createDestination(db, 1, { chatId: '-100111', title: 'Board one group', maxDestinations: 5 });
  assert.equal(await countActive(db, 1), 1);
  assert.equal(await countActive(db, 2), 0);
  await app.handleBoardUpdate(2, msg(ADMIN_ID, '/admin'));
  assert.ok(texts(api).some((t) => /Board 2/.test(t)), 'board 2 panel opened');
  assert.ok(!texts(api).some((t) => /Board one group/.test(t)), 'board 1 destination not shown on board 2');
});

test('same chat ID may be used on two boards, but not twice on one board', async () => {
  const { db } = await build();
  await createDestination(db, 1, { chatId: '-100222', title: 'Shared', maxDestinations: 5 });
  await createDestination(db, 2, { chatId: '-100222', title: 'Shared', maxDestinations: 5 });
  assert.equal(await countActive(db, 2), 1);
  await assert.rejects(createDestination(db, 1, { chatId: '-100222', title: 'Again', maxDestinations: 5 }));
});

test('start message is per board; each board replies with its own', async () => {
  const { db, api, app } = await build();
  await setStartMessage(db, 1, 'Board ONE hello {first_name}');
  assert.equal(await getStartMessage(db, 2), null);
  await app.handleBoardUpdate(1, msg(7001, '/start'));
  assert.ok(texts(api).some((t) => t === 'Board ONE hello Pat'), 'board 1 uses its own start message');
  api.calls.length = 0;
  await app.handleBoardUpdate(2, msg(7002, '/start'));
  assert.ok(texts(api).some((t) => t.startsWith('Hello Pat.')), 'board 2 uses the default');
  assert.ok(!texts(api).some((t) => /Board ONE/.test(t)));
});

test('a user who messages board 1 is a broadcast recipient of board 1 only', async () => {
  const { db, app } = await build();
  await app.handleBoardUpdate(1, msg(7001, 'hi'));
  assert.equal(await countRecipients(db, 1), 1);
  assert.equal(await countRecipients(db, 2), 0);
});

test('control bot: admins get the owner panel; a visitor gets one neutral reply and nothing is recorded', async () => {
  const { db, api, app } = await build();
  await app.handleControlUpdate(msg(ADMIN_ID, '/admin'));
  assert.ok(texts(api).some((t) => /Owner control panel/.test(t)));

  api.calls.length = 0;
  await app.handleControlUpdate(msg(7001, '/start'));
  assert.ok(texts(api).some((t) => /owner control bot/.test(t)));
  assert.equal(await countRecipients(db, 1), 0);
});

test('control bot: extra admins see the boards overview', async () => {
  const { api, app } = await build();
  await app.handleControlUpdate(cb(EXTRA, 'boards'));
  assert.ok(texts(api).some((t) => /Boards overview/.test(t)));
});

test('control bot: a board token is validated, stored, and a token already used elsewhere is refused', async () => {
  const identities = { [BOARD_TOKEN(1)]: { id: 301, is_bot: true, username: 'board_one_bot' } };
  identities[BOARD_TOKEN(2)] = { id: 301, is_bot: true, username: 'board_one_bot' }; // same bot as board 1
  const { db, api, app } = await build({ identities });

  await app.handleControlUpdate(cb(ADMIN_ID, 'board:1:tok'));
  await app.handleControlUpdate(msg(ADMIN_ID, BOARD_TOKEN(1)));
  const row = (await listBoards(db)).find((r) => r.board_no === 1);
  assert.equal(row.status, 'active');
  assert.equal(row.username, 'board_one_bot');
  assert.ok(!db.raw.prepare('SELECT token_enc FROM boards WHERE board_no = 1').get().token_enc.includes(BOARD_TOKEN(1)),
    'token is stored encrypted');

  api.calls.length = 0;
  await app.handleControlUpdate(cb(ADMIN_ID, 'board:2:tok'));
  await app.handleControlUpdate(msg(ADMIN_ID, BOARD_TOKEN(2)));
  assert.ok(texts(api).some((t) => /pehle se kisi board/.test(t)), 'duplicate identity refused');
  assert.equal((await listBoards(db)).find((r) => r.board_no === 2).status, 'empty');
  await app.botManager.stopAll();
});

test('clearing a board token keeps that board\'s data', async () => {
  const identities = { [BOARD_TOKEN(3)]: { id: 303, is_bot: true, username: 'board_three' } };
  const { db, app } = await build({ identities });
  await app.handleControlUpdate(cb(ADMIN_ID, 'board:3:tok'));
  await app.handleControlUpdate(msg(ADMIN_ID, BOARD_TOKEN(3)));
  await createDestination(db, 3, { chatId: '-100333', title: 'Kept', maxDestinations: 5 });
  await app.handleControlUpdate(cb(ADMIN_ID, 'board:3:clrok'));
  assert.equal((await listBoards(db)).find((r) => r.board_no === 3).status, 'empty');
  assert.equal(await countActive(db, 3), 1, 'destinations survive a token change');
  await app.botManager.stopAll();
});

test('backup channel is one global setting, set and reset from the control bot', async () => {
  const { db, app } = await build();
  assert.equal(await getBackupChannel(db, testConfig()), null);
  await app.handleControlUpdate(cb(ADMIN_ID, 'backup:set'));
  await app.handleControlUpdate(msg(ADMIN_ID, '-1009998887776'));
  assert.equal(await getBackupChannel(db, testConfig()), '-1009998887776');
  await app.handleControlUpdate(cb(ADMIN_ID, 'backup:clr'));
  assert.equal(await getBackupChannel(db, testConfig()), null);
});
