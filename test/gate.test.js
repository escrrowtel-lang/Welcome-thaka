import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, fakeApi, testConfig, silentLogger, ADMIN_ID, NOW } from './helpers.js';
import { createApp } from '../src/app.js';

let updateId = 9000;
const adminMsg = (text) => ({
  update_id: ++updateId,
  message: { message_id: updateId, date: 1, chat: { id: Number(ADMIN_ID), type: 'private' },
    from: { id: Number(ADMIN_ID), is_bot: false, first_name: 'A' }, text },
});
const adminBtn = (data) => ({
  update_id: ++updateId,
  callback_query: { id: `q${updateId}`, from: { id: Number(ADMIN_ID), is_bot: false, first_name: 'A' },
    message: { message_id: 1, date: 1, chat: { id: Number(ADMIN_ID), type: 'private' } }, data },
});
const sentTexts = (api) => api.calls.filter((c) => c.method === 'sendMessage').map((c) => c.params.text ?? '');
const lastText = (api) => sentTexts(api).at(-1) ?? '';

async function build() {
  const db = await memoryDb();
  const api = fakeApi();
  const app = createApp({
    config: testConfig(), db, api, logger: silentLogger, botInfo: { id: 1, username: 'prime' },
    now: () => NOW, sleep: async () => {},
  });
  return { db, api, app };
}

test('first use asks to set a password, and the panel stays locked until it is set', async () => {
  const { db, api, app } = await build();
  await app.handleUpdate(adminMsg('/admin'));
  assert.match(lastText(api), /password abhi set nahin hai/);
  assert.ok(!sentTexts(api).some((t) => t.includes('Admin panel')), 'menu not shown before password');
  await app.handleUpdate(adminMsg('short'));
  assert.match(lastText(api), /8/, 'too-short passwords are refused');
  await app.handleUpdate(adminMsg('a-strong-passphrase'));
  assert.ok(sentTexts(api).some((t) => /Password save ho gaya/.test(t)), 'save confirmation sent');
  const stored = db.raw.prepare("SELECT value FROM settings WHERE key = 'admin_password_hash'").get().value;
  assert.ok(stored.startsWith('scrypt$'));
  assert.ok(!stored.includes('strong-passphrase'), 'password never stored in plain text');
});

test('after lock, a wrong password is refused and the right one unlocks the panel', async () => {
  const { api, app } = await build();
  await app.handleUpdate(adminMsg('/admin'));
  await app.handleUpdate(adminMsg('a-strong-passphrase'));
  await app.handleUpdate(adminBtn('lock'));
  assert.match(lastText(api), /Panel locked/);

  await app.handleUpdate(adminBtn('menu'));
  assert.match(lastText(api), /locked hai/, 'buttons do nothing while locked');

  await app.handleUpdate(adminMsg('/admin'));
  await app.handleUpdate(adminMsg('wrong-guess-here'));
  assert.match(lastText(api), /Wrong password/);
  await app.handleUpdate(adminMsg('a-strong-passphrase'));
  assert.ok(sentTexts(api).some((t) => /Unlocked/.test(t)), 'unlock confirmation sent');
  assert.ok(sentTexts(api).some((t) => t.includes('Admin panel')));
});

test('five wrong passwords lock the prompt for 15 minutes', async () => {
  const { api, app } = await build();
  await app.handleUpdate(adminMsg('/admin'));
  await app.handleUpdate(adminMsg('a-strong-passphrase'));
  await app.handleUpdate(adminBtn('lock'));
  await app.handleUpdate(adminMsg('/admin'));
  for (let i = 0; i < 5; i += 1) await app.handleUpdate(adminMsg(`wrong-${i}-guess`));
  assert.match(lastText(api), /Too many wrong attempts/);
  await app.handleUpdate(adminMsg('a-strong-passphrase'));
  assert.match(lastText(api), /Too many wrong attempts/, 'correct password also refused during lockout');
});

test('helper bots screen lists bots after unlock and refuses token entry without BOT_SECRET_KEY', async () => {
  const { api, app } = await build();
  await app.handleUpdate(adminMsg('/admin'));
  await app.handleUpdate(adminMsg('a-strong-passphrase'));
  await app.handleUpdate(adminBtn('bots'));
  assert.match(lastText(api), /Helper bots \(0 of 5\)/);
  assert.match(lastText(api), /BOT_SECRET_KEY set nahin hai/);
  await app.handleUpdate(adminBtn('bot:add'));
  assert.match(lastText(api), /BOT_SECRET_KEY set nahin hai/, 'add refused without a secret key');
});

test('a non-admin cannot reach the password prompt or helper bots screen', async () => {
  const { api, app } = await build();
  await app.handleUpdate({
    update_id: ++updateId,
    callback_query: { id: 'z', from: { id: 5555, is_bot: false, first_name: 'X' }, message: { message_id: 1, date: 1, chat: { id: 5555, type: 'private' } }, data: 'bots' },
  });
  assert.ok(!api.calls.some((c) => c.method === 'sendMessage'), 'no admin reply goes to a non-admin');
});
