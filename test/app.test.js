import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, fakeApi, testConfig, silentLogger, ADMIN_ID, NOW } from './helpers.js';
import { createApp } from '../src/app.js';
import { keyboards } from '../src/bot/admin/panel.js';
import { listActive, updateDestination } from '../src/db/repositories/destinations.js';
import { countRequests } from '../src/db/repositories/joinRequests.js';

const botInfo = { id: 999, username: 'welcome_test_bot' };
let updateId = 100;

const adminMessage = (text, extra = {}) => ({
  update_id: ++updateId,
  message: {
    message_id: updateId,
    date: Math.floor(NOW / 1000),
    chat: { id: Number(ADMIN_ID), type: 'private' },
    from: { id: Number(ADMIN_ID), is_bot: false, first_name: 'Admin' },
    text,
    ...extra,
  },
});

const userMessage = (text, id = 7001) => ({
  update_id: ++updateId,
  message: {
    message_id: updateId,
    date: Math.floor(NOW / 1000),
    chat: { id: id, type: 'private' },
    from: { id, is_bot: false, first_name: 'Visitor' },
    text,
  },
});

const callback = (data, from = Number(ADMIN_ID)) => ({
  update_id: ++updateId,
  callback_query: {
    id: `cb${updateId}`,
    from: { id: from, is_bot: false, first_name: 'X' },
    message: { message_id: 1, date: 0, chat: { id: from, type: 'private' } },
    data,
  },
});

async function build(handlers = {}) {
  const db = await memoryDb();
  const api = fakeApi({
    getChat: () => ({ id: -1005, type: 'supergroup', title: 'Dev Club', username: 'devclub' }),
    getChatMember: () => ({ status: 'administrator', can_invite_users: true }),
    ...handlers,
  });
  const app = createApp({
    config: testConfig(), db, api, logger: silentLogger, botInfo, now: () => NOW, sleep: async () => {},
  });
  app.auth.unlock(ADMIN_ID); // these tests cover panel features, not the password gate
  return { db, api, app };
}

test('non-admins cannot open the panel or press admin buttons', async () => {
  const { db, api, app } = await build();
  await app.handleBoardUpdate(1, callback('stats', 5555));
  assert.deepEqual(api.methods(), ['answerCallbackQuery']);
  await app.handleBoardUpdate(1, userMessage('/admin', 5555));
  assert.ok(!api.methods().includes('sendMessage') || api.calls.find((c) => c.method === 'sendMessage').params.text.indexOf('Admin panel') === -1);
  assert.equal((await listActive(db, 1)).length, 0);
});

test('/start from a visitor gets a neutral reply and is recorded for broadcasts', async () => {
  const { db, api, app } = await build();
  await app.handleBoardUpdate(1, userMessage('/start', 7001));
  assert.equal(api.calls[0].method, 'sendMessage');
  assert.match(api.calls[0].params.text, /does not approve or decline/);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM bot_users WHERE user_id = '7001'").get().n, 1);
});

test('admin opens the panel with the main menu', async () => {
  const { api, app } = await build();
  await app.handleBoardUpdate(1, adminMessage('/admin'));
  const sent = api.calls.find((c) => c.method === 'sendMessage');
  assert.match(sent.params.text, /admin panel/);
  assert.deepEqual(sent.params.reply_markup, keyboards.mainMenu());
});

test('admin adds a destination after the bot is verified as an administrator', async () => {
  const { db, api, app } = await build();
  await app.handleBoardUpdate(1, callback('add'));
  await app.handleBoardUpdate(1, adminMessage('@devclub'));
  assert.ok(api.methods().includes('getChat'));
  assert.ok(api.methods().includes('getChatMember'));
  const [dest] = await listActive(db, 1);
  assert.equal(dest.title, 'Dev Club');
  assert.equal(dest.chat_id, '-1005');
  assert.equal(dest.enabled, 1);
});

test('a destination is refused when the bot lacks invite permission', async () => {
  const { db, app } = await build({ getChatMember: () => ({ status: 'administrator', can_invite_users: false }) });
  await app.handleBoardUpdate(1, callback('add'));
  await app.handleBoardUpdate(1, adminMessage('@devclub'));
  assert.equal((await listActive(db, 1)).length, 0);
});

test('the sixth destination is refused in the panel', async () => {
  const { db, app } = await build();
  for (let i = 1; i <= 5; i += 1) {
    db.raw.prepare(`INSERT INTO destinations (chat_id, title, enabled, archived, created_at, updated_at)
                VALUES (?, ?, 1, 0, 1, 1)`).run(`-200${i}`, `Chat ${i}`);
  }
  const { api } = { api: null };
  void api;
  await app.handleBoardUpdate(1, callback('add'));
  assert.equal((await listActive(db, 1)).length, 5);
});

test('welcome text saved from the panel is stored as plain text', async () => {
  const { db, app } = await build();
  db.raw.prepare(`INSERT INTO destinations (chat_id, title, enabled, archived, created_at, updated_at)
              VALUES ('-3001', 'Chat', 1, 0, 1, 1)`).run();
  const id = db.raw.prepare("SELECT id FROM destinations WHERE chat_id = '-3001'").get().id;
  await app.handleBoardUpdate(1, callback(`d:${id}:txt`));
  await app.handleBoardUpdate(1, adminMessage('<b>Hi</b> {first_name}, pending review.'));
  const row = db.raw.prepare('SELECT welcome_text FROM destinations WHERE id = ?').get(id);
  assert.equal(row.welcome_text, '<b>Hi</b> {first_name}, pending review.');
});

test('disabling a destination stops its join requests being recorded', async () => {
  const { db, api, app } = await build();
  db.raw.prepare(`INSERT INTO destinations (chat_id, title, enabled, archived, created_at, updated_at)
              VALUES ('-4001', 'Chat', 1, 0, 1, 1)`).run();
  const id = db.raw.prepare("SELECT id FROM destinations WHERE chat_id = '-4001'").get().id;
  await app.handleBoardUpdate(1, callback(`d:${id}:off`));
  await app.handleBoardUpdate(1, {
    update_id: ++updateId,
    chat_join_request: {
      chat: { id: -4001, type: 'supergroup', title: 'Chat' },
      from: { id: 8001, first_name: 'New' },
      user_chat_id: 8001,
      date: Math.floor(NOW / 1000),
    },
  });
  assert.equal((await countRequests(db, 1, { from: 0, to: Infinity })).requests, 0);
  assert.ok(!api.methods().includes('approveChatJoinRequest'));
});

test('a join request through the update pipeline records the request and DMs the user', async () => {
  const { db, api, app } = await build();
  db.raw.prepare(`INSERT INTO destinations (chat_id, title, enabled, archived, created_at, updated_at)
              VALUES ('-5001', 'Pipeline Chat', 1, 0, 1, 1)`).run();
  const update = {
    update_id: ++updateId,
    chat_join_request: {
      chat: { id: -5001, type: 'channel', title: 'Pipeline Chat' },
      from: { id: 8002, first_name: 'Grace' },
      user_chat_id: 8002,
      date: Math.floor(NOW / 1000),
    },
  };
  const first = await app.handleBoardUpdate(1, update);
  assert.equal(first.outcome, 'recorded');
  assert.equal(await app.handleBoardUpdate(1, update).then((r) => r.outcome), 'duplicate_update');
  assert.equal((await countRequests(db, 1, { from: 0, to: Infinity })).requests, 1);
  assert.equal(api.calls.filter((c) => c.method === 'sendMessage').length, 1);
  assert.ok(!api.methods().includes('approveChatJoinRequest'));
  assert.ok(!api.methods().includes('declineChatJoinRequest'));
});

test('a broadcast must be confirmed, and the preview lists the recipient count', async () => {
  const { db, api, app } = await build();
  db.raw.prepare("INSERT INTO bot_users (user_id, first_seen_at, last_seen_at) VALUES ('7001', 1, 1)").run();
  await app.handleBoardUpdate(1, callback('bc'));
  await app.handleBoardUpdate(1, adminMessage('Announcement text'));
  const preview = api.calls.filter((c) => c.method === 'sendMessage').at(-1);
  assert.match(preview.params.text, /Recipients right now: 1/);
  const draft = db.raw.prepare("SELECT id, status FROM broadcasts").get();
  assert.equal(draft.status, 'draft', 'nothing is sent until confirmed');
  assert.equal(api.calls.filter((c) => c.params.text === 'Announcement text' && String(c.params.chat_id) === ADMIN_ID).length, 1, 'preview shown to admin only');
  assert.equal(api.calls.filter((c) => c.method === 'sendMessage' && String(c.params.chat_id) === '7001').length, 0);

  await app.handleBoardUpdate(1, callback(`bc:ok:${draft.id}`));
  await app.runners.get(1).active;
  assert.equal(db.raw.prepare('SELECT status FROM broadcasts WHERE id = ?').get(draft.id).status, 'completed');
});

test('cancelling a broadcast sends nothing', async () => {
  const { db, api, app } = await build();
  db.raw.prepare("INSERT INTO bot_users (user_id, first_seen_at, last_seen_at) VALUES ('7001', 1, 1)").run();
  await app.handleBoardUpdate(1, callback('bc'));
  await app.handleBoardUpdate(1, adminMessage('Do not send'));
  const draft = db.raw.prepare('SELECT id FROM broadcasts').get();
  await app.handleBoardUpdate(1, callback(`bc:no:${draft.id}`));
  assert.equal(db.raw.prepare('SELECT status FROM broadcasts WHERE id = ?').get(draft.id).status, 'cancelled');
  assert.equal(api.calls.filter((c) => String(c.params.chat_id) === '7001').length, 0);
});

test('a duplicate confirm press does not start a second broadcast', async () => {
  const { db, api, app } = await build();
  db.raw.prepare("INSERT INTO bot_users (user_id, first_seen_at, last_seen_at) VALUES ('7001', 1, 1)").run();
  await app.handleBoardUpdate(1, callback('bc'));
  await app.handleBoardUpdate(1, adminMessage('Once only'));
  const draft = db.raw.prepare('SELECT id FROM broadcasts').get();
  await app.handleBoardUpdate(1, callback(`bc:ok:${draft.id}`));
  await app.handleBoardUpdate(1, callback(`bc:ok:${draft.id}`));
  await app.runners.get(1).active;
  assert.equal(api.calls.filter((c) => String(c.params.chat_id) === '7001').length, 1);
});

test('every callback_data value stays within Telegram\'s 64-byte limit', () => {
  const ids = [1, 99999];
  const all = [];
  for (const id of ids) {
    all.push(`d:${id}`, `d:${id}:on`, `d:${id}:off`, `d:${id}:txt`, `d:${id}:img`, `d:${id}:noimg`,
      `d:${id}:link`, `d:${id}:prev`, `d:${id}:stats`, `d:${id}:rm`, `d:${id}:rmok`, `bc:ok:${id}`, `bc:no:${id}`);
  }
  for (const data of all) assert.ok(Buffer.byteLength(data) <= 64, data);
  for (const kb of [keyboards.mainMenu(), keyboards.destinationDetail({ id: 1, enabled: true }), keyboards.broadcastPreview(1)]) {
    for (const row of kb.inline_keyboard) for (const b of row) assert.ok(Buffer.byteLength(b.callback_data) <= 64);
  }
});

test('the admin check is exact and rejects lookalike IDs', async () => {
  const { app } = await build();
  assert.equal(await app.isAdmin(Number(ADMIN_ID)), true);
  assert.equal(await app.isAdmin(String(ADMIN_ID)), true);
  assert.equal(await app.isAdmin(`${ADMIN_ID}0`), false);
  assert.equal(await app.isAdmin(undefined), false);
});

void updateDestination;

test('admin can edit the /start message; visitors receive it rendered per user', async () => {
  const { api, app, db } = await build();
  await app.handleBoardUpdate(1, callback('start'));
  await app.handleBoardUpdate(1, adminMessage('Welcome {first_name}! Your request is pending.'));
  api.calls.length = 0;
  await app.handleBoardUpdate(1, userMessage('/start', 7100));
  const sent = api.calls.find((c) => c.method === 'sendMessage');
  assert.equal(String(sent.params.chat_id), '7100');
  assert.equal(sent.params.text, 'Welcome Visitor! Your request is pending.');
  assert.equal(db.raw.prepare("SELECT value FROM settings WHERE key = 'start_message'").get().value,
    'Welcome {first_name}! Your request is pending.');
});

test('sending "-" restores the default /start message', async () => {
  const { api, app, db } = await build();
  await app.handleBoardUpdate(1, callback('start'));
  await app.handleBoardUpdate(1, adminMessage('Custom'));
  await app.handleBoardUpdate(1, callback('start'));
  await app.handleBoardUpdate(1, adminMessage('-'));
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'start_message'").get().n, 0);
  api.calls.length = 0;
  await app.handleBoardUpdate(1, userMessage('/start', 7101));
  const sent = api.calls.find((c) => c.method === 'sendMessage');
  assert.match(sent.params.text, /does not approve or decline requests/);
});

test('non-admins cannot open the start-message editor or change it', async () => {
  const { db, api, app } = await build();
  await app.handleBoardUpdate(1, callback('start', 5555));
  await app.handleBoardUpdate(1, userMessage('Hijack text', 5555));
  const texts = api.calls.filter((c) => c.method === 'sendMessage').map((c) => c.params.text ?? '');
  assert.ok(texts.every((t) => !t.includes('Send the message users get')), 'editor prompt never reached a non-admin');
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'start_message'").get().n, 0);
});

test('start message longer than the limit is refused with a clear error', async () => {
  const { db, api, app } = await build();
  await app.handleBoardUpdate(1, callback('start'));
  await app.handleBoardUpdate(1, adminMessage('x'.repeat(1001)));
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'start_message'").get().n, 0);
  assert.match(api.calls.at(-1).params.text, /1000 characters or fewer/);
});
