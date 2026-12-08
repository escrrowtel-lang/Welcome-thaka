import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, fakeApi, silentLogger, testConfig, NOW, TOKEN } from './helpers.js';
import { createBotManager, MAX_HELPER_BOTS, BotLimitError, DuplicateBotError } from '../src/services/botManager.js';
import { createDestination } from '../src/db/repositories/destinations.js';
import { countRequests } from '../src/db/repositories/joinRequests.js';
import { hasProcessedUpdate, markUpdateProcessed } from '../src/db/repositories/updates.js';
import { handleJoinRequest } from '../src/services/welcome.js';
import { encryptSecret, deriveKey } from '../src/security/secrets.js';

const SECRET = 'k'.repeat(40);
const PRIMARY_ID = 999;

// Each token maps to a fake Telegram identity. Tokens are the only thing that differs.
function clientFactory(identities) {
  return (token) => {
    const id = identities[token];
    return {
      async call(method) {
        if (method === 'getMe') {
          if (!id) { const e = new Error('Unauthorized'); e.code = 401; throw e; }
          return { id: id.id, username: id.username, is_bot: true };
        }
        return { ok: true };
      },
    };
  };
}

function helperConfig(overrides = {}) {
  return testConfig({ BOT_SECRET_KEY: SECRET, ...overrides });
}

const tokenFor = (n) => `${100000000 + n}:AAHelperToken_${n}_abcdefghijklmnopqrstuvwxyz`;

async function manager(db, identities, config = helperConfig()) {
  return createBotManager({
    db, config, logger: silentLogger, now: () => NOW,
    baseUrl: 'http://unused', controlTelegramId: PRIMARY_ID,
    clientFactory: clientFactory(identities),
  });
}

test('a helper bot is validated, its token stored encrypted, and the plaintext never appears', async () => {
  const db = await memoryDb();
  const identities = { [tokenFor(1)]: { id: 111, username: 'group_helper_1' } };
  const m = await manager(db, identities);
  const added = await m.addBot(1, { token: tokenFor(1), label: 'helper' });
  assert.equal(added.username, 'group_helper_1');
  const row = db.raw.prepare('SELECT * FROM bots WHERE id = ?').get(added.id);
  assert.ok(!JSON.stringify(row).includes(tokenFor(1)), 'token not in any column');
  assert.match(row.token_hint, /^…/);
  assert.equal(row.telegram_id, '111');
  await m.stopAll();
});

test('at most five helper bots can be added', async () => {
  const db = await memoryDb();
  const identities = {};
  for (let i = 1; i <= MAX_HELPER_BOTS + 1; i += 1) identities[tokenFor(i)] = { id: 200 + i, username: `h${i}` };
  const m = await manager(db, identities);
  for (let i = 1; i <= MAX_HELPER_BOTS; i += 1) await m.addBot(1, { token: tokenFor(i), label: 'h' });
  await assert.rejects(m.addBot(1, { token: tokenFor(6), label: 'h' }), BotLimitError);
  await m.stopAll();
});

test('the main bot and duplicate bots are refused', async () => {
  const db = await memoryDb();
  const identities = { [tokenFor(1)]: { id: PRIMARY_ID, username: 'prime_bot' }, [tokenFor(2)]: { id: 222, username: 'h2' } };
  const m = await manager(db, identities);
  await assert.rejects(m.addBot(1, { token: tokenFor(1), label: 'h' }), DuplicateBotError, 'same identity as main bot');
  await m.addBot(1, { token: tokenFor(2), label: 'h' });
  await assert.rejects(m.addBot(1, { token: tokenFor(2), label: 'h' }), DuplicateBotError, 'added twice');
  await m.stopAll();
});

test('an invalid token is rejected before anything is stored', async () => {
  const db = await memoryDb();
  const m = await manager(db, {});
  await assert.rejects(m.addBot(1, { token: tokenFor(9), label: 'h' }));
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM bots').get().n, 0);
});

test('adding is refused when BOT_SECRET_KEY is not configured', async () => {
  const db = await memoryDb();
  const m = await manager(db, { [tokenFor(1)]: { id: 1, username: 'x' } }, testConfig());
  await assert.rejects(m.addBot(1, { token: tokenFor(1), label: 'h' }), /BOT_SECRET_KEY/);
});

test('removing a helper bot blanks its token but keeps the row for history', async () => {
  const db = await memoryDb();
  const m = await manager(db, { [tokenFor(1)]: { id: 111, username: 'h1' } });
  const added = await m.addBot(1, { token: tokenFor(1), label: 'h' });
  assert.equal(await m.removeHelperBot(added.id), true);
  const row = db.raw.prepare('SELECT status, token_enc, token_hint FROM bots WHERE id = ?').get(added.id);
  assert.equal(row.status, 'removed');
  assert.equal(row.token_enc, null);
  assert.equal(row.token_hint, null);
  // The same bot can be added again afterwards (with a new token from the admin).
  const again = await m.addBot(1, { token: tokenFor(1), label: 'h' });
  assert.ok(again.id > added.id);
});

test('stored tokens are decrypted on startup and bad blobs mark the bot invalid', async () => {
  const db = await memoryDb();
  const good = tokenFor(3);
  db.raw.prepare(`INSERT INTO bots (label, token_enc, token_hint, telegram_id, status, created_at, updated_at)
              VALUES ('ok', ?, '…x', '333', 'active', 1, 1)`).run(encryptSecret(deriveKey(SECRET), good));
  db.raw.prepare(`INSERT INTO bots (label, token_enc, token_hint, telegram_id, status, created_at, updated_at)
              VALUES ('broken', 'v1:AAAA:AAAA:AAAA', '…y', '444', 'active', 1, 1)`).run();
  const m = await manager(db, {});
  await m.startAll();
  assert.equal(m.runningCount(), 1, 'only the decryptable bot starts');
  assert.equal(db.raw.prepare("SELECT status FROM bots WHERE label = 'broken'").get().status, 'invalid');
  await m.stopAll();
});

test('the same update id from two bots is not treated as a duplicate', async () => {
  const db = await memoryDb();
  await markUpdateProcessed(db, 'bot:1', 500, NOW);
  assert.equal(await hasProcessedUpdate(db, 'bot:1', 500), true);
  assert.equal(await hasProcessedUpdate(db, 'bot:2', 500), false);
  assert.equal(await hasProcessedUpdate(db, 'primary', 500), false);
});

test('a join request is DM-ed by the bot that received it and stamped with that bot', async () => {
  const db = await memoryDb();
  const dest = await createDestination(db, 1, { chatId: '-100555', title: 'Group', maxDestinations: 5 });
  const helperApi = fakeApi();
  const reqDate = Math.floor(NOW / 1000);
  const out = await handleJoinRequest({ db, board: 1, api: helperApi, logger: silentLogger, botKey: 'bot:7', now: NOW }, {
    chat: { id: -100555, title: 'Group' },
    from: { id: 9001, first_name: 'Ravi' },
    user_chat_id: 9001,
    date: reqDate,
  });
  assert.equal(out.dm.status, 'sent');
  assert.equal(helperApi.calls[0].method, 'sendMessage', 'DM sent through the helper bot client');
  const row = db.raw.prepare('SELECT bot_key, destination_id FROM join_requests').get();
  assert.equal(row.bot_key, 'bot:7');
  assert.equal(row.destination_id, dest.id);
});

test('when two helper bots are admins of the same chat, the request is counted and DM-ed once', async () => {
  const db = await memoryDb();
  await createDestination(db, 1, { chatId: '-100666', title: 'Shared', maxDestinations: 5 });
  const reqDate = Math.floor(NOW / 1000);
  const update = {
    chat: { id: -100666, title: 'Shared' },
    from: { id: 9002, first_name: 'Asha' },
    user_chat_id: 9002,
    date: reqDate,
  };
  const apiA = fakeApi();
  const apiB = fakeApi();
  await handleJoinRequest({ db, board: 1, api: apiA, logger: silentLogger, botKey: 'bot:1', now: NOW }, update);
  const second = await handleJoinRequest({ db, board: 1, api: apiB, logger: silentLogger, botKey: 'bot:2', now: NOW }, update);
  assert.equal(second.outcome, 'duplicate');
  assert.equal(apiB.calls.length, 0, 'second bot does not DM again');
  assert.equal((await countRequests(db, 1, { from: 0, to: Infinity })).requests, 1);
});
