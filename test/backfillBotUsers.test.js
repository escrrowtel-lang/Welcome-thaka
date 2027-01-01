// Reconciliation script: pulls historical join-request-only users (whose welcome DM
// was delivered before the join-request-upserts-bot_users fix existed) into bot_users.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, fakeApi, apiError, silentLogger, NOW } from './helpers.js';
import { handleJoinRequest } from '../src/services/welcome.js';
import { createDestination, updateDestination } from '../src/db/repositories/destinations.js';
import { backfillFromJoinRequests, countRecipients, markBlocked, upsertBotUser } from '../src/db/repositories/users.js';

const CHAT_ID = -1001000000001;
const reqDate = Math.floor(NOW / 1000);

async function setup() {
  const db = await memoryDb();
  const dest = await createDestination(db, 1, { chatId: String(CHAT_ID), title: 'Dev Club', maxDestinations: 5 });
  await updateDestination(db, dest.id, { welcome_text: 'Hi {first_name}, pending.' });
  return { db, dest };
}

const joinRequest = (overrides = {}) => ({
  chat: { id: CHAT_ID, title: 'Dev Club', type: 'supergroup' },
  from: { id: 555, first_name: 'Ada', username: 'ada' },
  user_chat_id: 555,
  date: reqDate,
  ...overrides,
});

// Simulates a request recorded before the fix existed: DM delivered, but never
// upserted into bot_users (as would have happened with the old welcome.js code).
async function simulateLegacySentRequest(db, { userId, username, requestedAt }) {
  const api = fakeApi();
  await handleJoinRequest({ db, board: 1, api, logger: silentLogger, now: requestedAt },
    joinRequest({ from: { id: userId, first_name: 'X', username }, user_chat_id: userId, date: Math.floor(requestedAt / 1000) }));
  // Undo what the new code just did, to reproduce the pre-fix state.
  await db.run('DELETE FROM bot_users WHERE board_no = 1 AND user_id = ?', [String(userId)]);
}

test('backfill adds users whose DM was delivered but who are missing from bot_users', async () => {
  const { db } = await setup();
  await simulateLegacySentRequest(db, { userId: 111, username: 'legacy_user', requestedAt: NOW });
  assert.equal(await countRecipients(db, 1), 0, 'not reachable yet, same as before the fix');

  const added = await backfillFromJoinRequests(db, 1);
  assert.equal(added, 1);
  assert.equal(await countRecipients(db, 1), 1);
});

test('backfill never resends an already-blocked user', async () => {
  const { db } = await setup();
  await simulateLegacySentRequest(db, { userId: 222, username: 'was_blocked', requestedAt: NOW });
  await upsertBotUser(db, 1, { userId: 222, username: 'was_blocked', now: NOW });
  await markBlocked(db, 1, 222, NOW);
  assert.equal(await countRecipients(db, 1), 0, 'blocked users are not reachable');

  const added = await backfillFromJoinRequests(db, 1);
  assert.equal(added, 0, 'already present (blocked); nothing new to insert');
  assert.equal(await countRecipients(db, 1), 0, 'still blocked — backfill must not undo that');
});

test('backfill is a no-op on re-run (never double-counts)', async () => {
  const { db } = await setup();
  await simulateLegacySentRequest(db, { userId: 333, username: 'legacy2', requestedAt: NOW });
  const firstRun = await backfillFromJoinRequests(db, 1);
  assert.equal(firstRun, 1);
  const secondRun = await backfillFromJoinRequests(db, 1);
  assert.equal(secondRun, 0);
  assert.equal(await countRecipients(db, 1), 1);
});

test('a failed (never delivered) join request is not backfilled', async () => {
  const { db } = await setup();
  const failApi = fakeApi({ sendMessage: apiError('sendMessage', 403, 'Forbidden: bot was blocked by the user') });
  await handleJoinRequest({ db, board: 1, api: failApi, logger: silentLogger, now: NOW },
    joinRequest({ from: { id: 444, first_name: 'Y', username: 'never_dmd' }, user_chat_id: 444 }));

  const added = await backfillFromJoinRequests(db, 1);
  assert.equal(added, 0);
  assert.equal(await countRecipients(db, 1), 0);
});
