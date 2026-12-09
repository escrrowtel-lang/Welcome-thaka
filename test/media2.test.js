// Two welcome media (album) and the auto-accept option.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, fakeApi, apiError, testConfig, silentLogger, ADMIN_ID, NOW } from './helpers.js';
import { createApp } from '../src/app.js';
import { createDestination, getActiveById } from '../src/db/repositories/destinations.js';
import { sendWelcomeDm, handleJoinRequest } from '../src/services/welcome.js';
import { storeWelcomeMedia, clearWelcomeImage } from '../src/services/media.js';
import { getExtraMedia } from '../src/db/repositories/welcomeMedia.js';
import { isAutoAcceptOn, setAutoAccept } from '../src/services/autoAccept.js';

const dest = (over = {}) => ({
  id: 1, title: 'Room', welcome_text: 'Welcome {first_name}', welcome_image_file_id: 'PHOTO1',
  welcome_media_type: 'photo', extra_url: 'https://example.com/rules', button_label: 'Rules',
  ...over,
});
const vars = { first_name: 'Ann' };

test('two media go as one album, then the text with buttons', async () => {
  const api = fakeApi();
  const result = await sendWelcomeDm({
    api, logger: silentLogger, dest: dest(), vars, userChatId: 4001,
    extraMedia: { type: 'video', fileId: 'VIDEO2' },
  });
  assert.equal(result.status, 'sent');
  assert.deepEqual(api.methods(), ['sendMediaGroup', 'sendMessage']);
  const album = api.calls[0].params.media;
  assert.deepEqual(album, [{ type: 'photo', media: 'PHOTO1' }, { type: 'video', media: 'VIDEO2' }]);
  const text = api.calls[1].params;
  assert.equal(text.text, 'Welcome Ann');
  assert.equal(text.reply_markup.inline_keyboard[0][0].text, 'Rules', 'buttons are on the text message');
});

test('if the album is refused, the first media is still sent alone', async () => {
  const api = fakeApi({
    sendMediaGroup: () => { throw apiError('sendMediaGroup', 400, 'Bad Request: wrong file identifier'); },
  });
  const result = await sendWelcomeDm({
    api, logger: silentLogger, dest: dest(), vars, userChatId: 4001,
    extraMedia: { type: 'video', fileId: 'BAD' },
  });
  assert.equal(result.status, 'sent');
  assert.deepEqual(api.methods(), ['sendMediaGroup', 'sendPhoto']);
  assert.equal(result.reason, 'media_fallback');
});

test('one media alone is unchanged: a single captioned message with buttons', async () => {
  const api = fakeApi();
  await sendWelcomeDm({ api, logger: silentLogger, dest: dest(), vars, userChatId: 4001, extraMedia: null });
  assert.deepEqual(api.methods(), ['sendPhoto']);
  assert.equal(api.calls[0].params.caption, 'Welcome Ann');
});

test('second media slot is stored and cleared without touching the first', async () => {
  const db = await memoryDb();
  const d = await createDestination(db, 1, { chatId: '-100880', title: 'Slots', maxDestinations: 5 });
  await storeWelcomeMedia({ db, api: fakeApi(), logger: silentLogger, destinationId: d.id, media: { type: 'photo', fileId: 'P-ONE' }, slot: 1 });
  await storeWelcomeMedia({ db, api: fakeApi(), logger: silentLogger, destinationId: d.id, media: { type: 'video', fileId: 'V-TWO' }, slot: 2 });
  assert.equal((await getActiveById(db, 1, d.id)).welcome_image_file_id, 'P-ONE');
  assert.equal((await getExtraMedia(db, d.id)).fileId, 'V-TWO');
  await clearWelcomeImage({ db, destinationId: d.id, slot: 2 });
  assert.equal(await getExtraMedia(db, d.id), null);
  assert.equal((await getActiveById(db, 1, d.id)).welcome_image_file_id, 'P-ONE');
});

test('auto-accept: off by default; when on, the request is approved right after the DM', async () => {
  const db = await memoryDb();
  const d = await createDestination(db, 1, { chatId: '-100990', title: 'Accept Room', maxDestinations: 5 });
  assert.equal(await isAutoAcceptOn(db, 1), false);

  const jr = {
    chat: { id: -100990, type: 'supergroup', title: 'Accept Room' },
    from: { id: 4010, is_bot: false, first_name: 'Ann' },
    date: Math.floor(NOW / 1000),
    user_chat_id: 4010,
  };
  const api = fakeApi();
  await handleJoinRequest({ db, api, logger: silentLogger, board: 1, now: NOW }, jr);
  assert.ok(!api.methods().includes('approveChatJoinRequest'), 'no approve while auto-accept is off');

  // Turn it on from the board panel, then send another request.
  const app = createApp({ config: testConfig(), db, api, logger: silentLogger, botInfo: { id: 999, username: 'b' }, now: () => NOW, sleep: async () => {} });
  app.auth.unlock(ADMIN_ID);
  await app.handleBoardUpdate(1, { update_id: 90001, callback_query: { id: 'q', from: { id: Number(ADMIN_ID), is_bot: false, first_name: 'A' }, message: { message_id: 1, date: 1, chat: { id: Number(ADMIN_ID), type: 'private' } }, data: 'acc' } });
  assert.equal(await isAutoAcceptOn(db, 1), true);

  const jr2 = { ...jr, from: { ...jr.from, id: 4011 }, user_chat_id: 4011 };
  await handleJoinRequest({ db, api, logger: silentLogger, board: 1, now: NOW }, jr2);
  const approve = api.calls.find((c) => c.method === 'approveChatJoinRequest');
  assert.ok(approve, 'approved right after the welcome DM');
  assert.equal(approve.params.user_id, 4011);
  assert.equal(String(approve.params.chat_id), '-100990');
  assert.ok(d.id);
});

test('auto-accept: a failed DM leaves the request pending (no approve)', async () => {
  const db = await memoryDb();
  await createDestination(db, 1, { chatId: '-100991', title: 'Pending Room', maxDestinations: 5 });
  await setAutoAccept(db, 1, true);
  const api = fakeApi({ sendMessage: new Error('boom') });
  const jr = {
    chat: { id: -100991, type: 'supergroup', title: 'Pending Room' },
    from: { id: 4020, is_bot: false, first_name: 'Bo' },
    date: Math.floor(NOW / 1000),
    user_chat_id: 4020,
  };
  await handleJoinRequest({ db, api, logger: silentLogger, board: 1, now: NOW }, jr);
  assert.ok(!api.methods().includes('approveChatJoinRequest'));
});

