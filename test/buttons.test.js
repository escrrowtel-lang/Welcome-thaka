// Welcome message buttons: set Button 1 and 2 (link, then name), remove them, and rename Share.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, fakeApi, testConfig, silentLogger, ADMIN_ID, NOW } from './helpers.js';
import { createApp } from '../src/app.js';
import { createDestination, getActiveById } from '../src/db/repositories/destinations.js';
import { buildWelcomePayload } from '../src/services/welcome.js';

let updateId = 60000;
const msg = (from, text) => ({ update_id: ++updateId, message: { message_id: updateId, date: 1, chat: { id: Number(from), type: 'private' }, from: { id: Number(from), is_bot: false, first_name: 'Pat' }, text } });
const cb = (from, data) => ({ update_id: ++updateId, callback_query: { id: `q${updateId}`, from: { id: Number(from), is_bot: false, first_name: 'Pat' }, message: { message_id: 1, date: 1, chat: { id: Number(from), type: 'private' } }, data } });
const sent = (api) => api.calls.filter((c) => c.method === 'sendMessage').map((c) => c.params);

async function setup() {
  const db = await memoryDb();
  const api = fakeApi();
  const app = createApp({ config: testConfig(), db, api, logger: silentLogger, botInfo: { id: 999, username: 'b' }, now: () => NOW, sleep: async () => {} });
  app.auth.unlock(ADMIN_ID);
  const dest = await createDestination(db, 1, { chatId: '-100555', title: 'Rules Room', maxDestinations: 5 });
  return { db, api, app, id: dest.id };
}

test('buttons: Button 1 is set with a link first, then a name', async () => {
  const { db, api, app, id } = await setup();
  await app.handleBoardUpdate(1, cb(ADMIN_ID, `d:${id}:b1`));
  await app.handleBoardUpdate(1, msg(ADMIN_ID, 'http://insecure.example'));
  let dest = await getActiveById(db, 1, id);
  assert.equal(dest.extra_url, null, 'http link rejected');
  await app.handleBoardUpdate(1, msg(ADMIN_ID, 'https://example.com/rules'));
  assert.equal((await getActiveById(db, 1, id)).extra_url, null, 'link alone does not save yet');
  await app.handleBoardUpdate(1, msg(ADMIN_ID, 'Read the rules'));
  dest = await getActiveById(db, 1, id);
  assert.equal(dest.extra_url, 'https://example.com/rules');
  assert.equal(dest.button_label, 'Read the rules');
  assert.ok(sent(api).some((p) => /Buttons · Rules Room/.test(p.text)), 'buttons screen shown after save');
});

test('buttons: Button 2 can be set and removed without touching Button 1', async () => {
  const { db, app, id } = await setup();
  await app.handleBoardUpdate(1, cb(ADMIN_ID, `d:${id}:b1`));
  await app.handleBoardUpdate(1, msg(ADMIN_ID, 'https://example.com/a'));
  await app.handleBoardUpdate(1, msg(ADMIN_ID, 'One'));
  await app.handleBoardUpdate(1, cb(ADMIN_ID, `d:${id}:b2`));
  await app.handleBoardUpdate(1, msg(ADMIN_ID, 'https://example.com/b'));
  await app.handleBoardUpdate(1, msg(ADMIN_ID, 'Two'));
  let dest = await getActiveById(db, 1, id);
  assert.equal(dest.button2_label, 'Two');
  await app.handleBoardUpdate(1, cb(ADMIN_ID, `d:${id}:b2rm`));
  dest = await getActiveById(db, 1, id);
  assert.equal(dest.button2_url, null);
  assert.equal(dest.extra_url, 'https://example.com/a', 'Button 1 kept');
});

test('share: admin can rename Share, and "-" restores the default name', async () => {
  const { db, app, id } = await setup();
  await app.handleBoardUpdate(1, cb(ADMIN_ID, `d:${id}:share`));
  await app.handleBoardUpdate(1, msg(ADMIN_ID, 'Tell a friend'));
  assert.equal((await getActiveById(db, 1, id)).share_label, 'Tell a friend');
  await app.handleBoardUpdate(1, cb(ADMIN_ID, `d:${id}:share`));
  await app.handleBoardUpdate(1, msg(ADMIN_ID, '-'));
  assert.equal((await getActiveById(db, 1, id)).share_label, null);
});

test('payload: buttons appear in order, Share last, with the renamed label', () => {
  const dest = {
    title: 'Room', welcome_text: 'hi', extra_url: 'https://example.com/a', button_label: 'Rules',
    button2_url: 'https://example.com/b', button2_label: 'Join', share_label: 'Tell a friend',
  };
  const { replyMarkup } = buildWelcomePayload(dest, {}, { chatUsername: 'room' });
  const labels = replyMarkup.inline_keyboard.map((row) => row[0].text);
  assert.deepEqual(labels, ['Rules', 'Join', 'Tell a friend']);
  const shareUrl = replyMarkup.inline_keyboard[2][0].url;
  assert.match(shareUrl, /^https:\/\/t\.me\/share\/url\?/);
});

test('payload: default Share label is used when none is set', () => {
  const { replyMarkup } = buildWelcomePayload({ title: 'Room', welcome_text: 'hi' }, {}, { chatUsername: 'room' });
  assert.equal(replyMarkup.inline_keyboard[0][0].text, '📤 Share');
});

test('button 3: admin link replaces the Share action; removing it restores Share', async () => {
  const { db, api, app, id } = await setup();
  await app.handleBoardUpdate(1, cb(ADMIN_ID, `d:${id}:sharelink`));
  await app.handleBoardUpdate(1, msg(ADMIN_ID, 'http://insecure.example'));
  assert.equal((await getActiveById(db, 1, id)).share_url, null, 'http link rejected');
  await app.handleBoardUpdate(1, msg(ADMIN_ID, 'https://example.com/join'));
  assert.equal((await getActiveById(db, 1, id)).share_url, null, 'link alone does not save yet');
  await app.handleBoardUpdate(1, msg(ADMIN_ID, 'Open Site'));
  let dest = await getActiveById(db, 1, id);
  assert.equal(dest.share_url, 'https://example.com/join');
  assert.equal(dest.share_label, 'Open Site');

  const withLink = buildWelcomePayload(dest, {}, { chatUsername: 'rules_room' }).replyMarkup.inline_keyboard;
  assert.deepEqual(withLink.at(-1), [{ text: 'Open Site', url: 'https://example.com/join' }]);

  await app.handleBoardUpdate(1, cb(ADMIN_ID, `d:${id}:sharerm`));
  dest = await getActiveById(db, 1, id);
  assert.equal(dest.share_url, null);
  const shareOnly = buildWelcomePayload(dest, {}, { chatUsername: 'rules_room' }).replyMarkup.inline_keyboard;
  assert.match(shareOnly.at(-1)[0].url, /^https:\/\/t\.me\/share\/url\?/);
  assert.equal(shareOnly.at(-1)[0].text, '📤 Share');
  assert.ok(api);
});
