import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, fakeApi, apiError, silentLogger, NOW } from './helpers.js';
import { handleJoinRequest } from '../src/services/welcome.js';
import { createDestination, updateDestination, archiveDestination } from '../src/db/repositories/destinations.js';
import { countRequests } from '../src/db/repositories/joinRequests.js';
import { countRecipients } from '../src/db/repositories/users.js';
import { DELIVERY_REASONS } from '../src/telegram/errors.js';

const CHAT_ID = -1001000000001;
const reqDate = Math.floor(NOW / 1000);

async function setup(overrides = {}) {
  const db = await memoryDb();
  const dest = await createDestination(db, 1, { chatId: String(CHAT_ID), title: 'Dev Club', username: 'devclub', maxDestinations: 5 });
  await updateDestination(db, dest.id, {
    welcome_text: 'Hi {first_name}, request for {chat_title} received. Still pending.',
    ...overrides.destFields,
  });
  return { db, dest };
}

const joinRequest = (overrides = {}) => ({
  chat: { id: CHAT_ID, title: 'Dev Club', username: 'devclub', type: 'supergroup' },
  from: { id: 555, first_name: 'Ada', username: 'ada' },
  user_chat_id: 555,
  date: reqDate,
  ...overrides,
});

const FORBIDDEN_METHODS = ['approveChatJoinRequest', 'declineChatJoinRequest'];

test('records a pending request and sends the welcome text', async () => {
  const { db } = await setup();
  const api = fakeApi();
  const out = await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest());
  assert.equal(out.outcome, 'recorded');
  assert.equal(out.dm.status, 'sent');
  assert.deepEqual(api.methods(), ['sendMessage']);
  assert.equal(api.calls[0].params.chat_id, 555);
  assert.match(api.calls[0].params.text, /Hi Ada, request for Dev Club received/);
  assert.equal(api.calls[0].params.parse_mode, undefined, 'plain text: admin input cannot inject markup');
  assert.equal((await countRequests(db, 1, { from: 0, to: Infinity })).requests, 1);
});

test('never calls approve or decline', async () => {
  const { db } = await setup();
  const api = fakeApi();
  await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest());
  for (const m of FORBIDDEN_METHODS) assert.ok(!api.methods().includes(m), `called ${m}`);
});

test('a repeated update for the same request is not counted or re-sent', async () => {
  const { db } = await setup();
  const api = fakeApi();
  const ctx = { db, board: 1, api, logger: silentLogger, now: NOW };
  await handleJoinRequest(ctx, joinRequest());
  const again = await handleJoinRequest(ctx, joinRequest());
  assert.equal(again.outcome, 'duplicate');
  assert.equal(api.calls.length, 1, 'only one DM was sent');
  assert.equal((await countRequests(db, 1, { from: 0, to: Infinity })).requests, 1);
});

test('a new request from the same user later is recorded separately', async () => {
  const { db } = await setup();
  const api = fakeApi();
  const ctx = { db, board: 1, api, logger: silentLogger, now: NOW };
  await handleJoinRequest(ctx, joinRequest());
  await handleJoinRequest(ctx, joinRequest({ date: reqDate + 3600 }));
  assert.equal((await countRequests(db, 1, { from: 0, to: Infinity })).requests, 2);
});

test('a delivered welcome DM makes the user broadcast-reachable, not just direct messagers', async () => {
  const { db } = await setup();
  const api = fakeApi();
  await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest());
  // This user never sent the bot a direct message; the welcome DM alone should count them.
  assert.equal(await countRecipients(db, 1), 1);
});

test('a failed welcome DM does not add the user as a broadcast recipient', async () => {
  const { db } = await setup();
  const api = fakeApi({ sendMessage: apiError('sendMessage', 403, 'Forbidden: bot was blocked by the user') });
  await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest());
  assert.equal(await countRecipients(db, 1), 0);
});

test('a failed DM is recorded as failed and never reported as sent', async () => {
  const { db } = await setup();
  const api = fakeApi({ sendMessage: apiError('sendMessage', 403, 'Forbidden: bot was blocked by the user') });
  const out = await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest());
  assert.equal(out.dm.status, 'failed');
  assert.equal(out.dm.reason, DELIVERY_REASONS.BLOCKED);
  const counts = await countRequests(db, 1, { from: 0, to: Infinity });
  assert.equal(counts.dmSent, 0);
  assert.equal(counts.dmFailed, 1);
});

test('rate limiting is recorded as a failure, not retried in a loop', async () => {
  const { db } = await setup();
  const api = fakeApi({ sendMessage: apiError('sendMessage', 429, 'Too Many Requests', { retry_after: 5 }) });
  const out = await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest());
  assert.equal(out.dm.reason, DELIVERY_REASONS.RATE_LIMITED);
  assert.equal(api.calls.length, 1);
});

test('welcome image is sent as a photo with the text as caption', async () => {
  const { db, dest } = await setup();
  await updateDestination(db, dest.id, { welcome_image_file_id: 'PHOTO_FILE', button_label: 'Rules', extra_url: 'https://example.com/rules' });
  const api = fakeApi();
  const out = await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest());
  assert.equal(out.dm.status, 'sent');
  assert.deepEqual(api.methods(), ['sendPhoto']);
  assert.equal(api.calls[0].params.photo, 'PHOTO_FILE');
  assert.equal(api.calls[0].params.reply_markup.inline_keyboard[0][0].url, 'https://example.com/rules');
});

test('welcome video is sent with sendVideo', async () => {
  const { db, dest } = await setup();
  await updateDestination(db, dest.id, { welcome_image_file_id: 'VID_FILE', welcome_media_type: 'video' });
  const api = fakeApi();
  const out = await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest());
  assert.equal(out.dm.status, 'sent');
  assert.deepEqual(api.methods(), ['sendVideo']);
  assert.equal(api.calls[0].params.video, 'VID_FILE');
});

test('a bad video reference falls back to the text message', async () => {
  const { db, dest } = await setup();
  await updateDestination(db, dest.id, { welcome_image_file_id: 'STALE_VID', welcome_media_type: 'video' });
  const api = fakeApi({ sendVideo: apiError('sendVideo', 400, 'Bad Request: wrong file identifier') });
  const out = await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest());
  assert.equal(out.dm.reason, 'text_fallback');
  assert.deepEqual(api.methods(), ['sendVideo', 'sendMessage']);
});

test('a bad image reference falls back to the text message', async () => {
  const { db, dest } = await setup();
  await updateDestination(db, dest.id, { welcome_image_file_id: 'STALE' });
  const api = fakeApi({ sendPhoto: apiError('sendPhoto', 400, 'Bad Request: wrong file identifier') });
  const out = await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest());
  assert.equal(out.dm.status, 'sent');
  assert.equal(out.dm.reason, 'text_fallback');
  assert.deepEqual(api.methods(), ['sendPhoto', 'sendMessage']);
});

test('requests for unknown, disabled or archived chats are ignored', async () => {
  const { db, dest } = await setup();
  const api = fakeApi();
  const ctx = { db, board: 1, api, logger: silentLogger, now: NOW };
  assert.equal((await handleJoinRequest(ctx, joinRequest({ chat: { id: -999, title: 'Other' } }))).reason, 'unknown_chat');
  await updateDestination(db, dest.id, { enabled: false });
  assert.equal((await handleJoinRequest(ctx, joinRequest())).reason, 'destination_disabled');
  await updateDestination(db, dest.id, { enabled: true });
  await archiveDestination(db, dest.id);
  assert.equal((await handleJoinRequest(ctx, joinRequest())).reason, 'unknown_chat');
  assert.equal(api.calls.length, 0);
});

test('the default message says the request is pending, not approved', async () => {
  const { db, dest } = await setup();
  await updateDestination(db, dest.id, { welcome_text: null });
  const api = fakeApi();
  await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: NOW }, joinRequest());
  const text = api.calls[0].params.text;
  assert.match(text, /pending/);
  assert.doesNotMatch(text, /you (have been|are now) approved/i);
});

test('counts per destination are kept separately', async () => {
  const { db } = await setup();
  const second = await createDestination(db, 1, { chatId: '-1002', title: 'Second', maxDestinations: 5 });
  const api = fakeApi();
  const ctx = { db, board: 1, api, logger: silentLogger, now: NOW };
  await handleJoinRequest(ctx, joinRequest());
  await handleJoinRequest(ctx, joinRequest({ chat: { id: -1002, title: 'Second' }, date: reqDate + 1 }));
  assert.equal((await countRequests(db, 1, { from: 0, to: Infinity, destinationId: second.id })).requests, 1);
  assert.equal((await countRequests(db, 1, { from: 0, to: Infinity })).requests, 2);
});
