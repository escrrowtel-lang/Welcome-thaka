// End-to-end: starts the real bot process against a local mock of the Telegram
// Bot API, delivers a join request, checks the DM and the database, then stops
// the process with SIGTERM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db/client.js';
import { migrate } from '../src/db/database.js';
import { createDestination } from '../src/db/repositories/destinations.js';
import { TOKEN, ADMIN_ID, NOW } from './helpers.js';
import { deriveKey, encryptSecret, tokenHint } from '../src/security/secrets.js';

// Board 1 has its own bot. Join requests reach that bot, not the control bot.
const BOARD_TOKEN = '222222222:AAE2EBoardToken_abcdefghijklmnopqrstuvwx';
const BOARD_ID = 998;
const CONTROL_ID = 999;
const SECRET = 'e2e-secret-key-for-tests-only-0123456789';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHAT_ID = -100777;

function startMockTelegram(onCall) {
  let sentJoin = false;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      // URL shape: /bot<token>/<method>
      const [, botPart = '', method = ''] = req.url.split('/');
      const token = botPart.replace(/^bot/, '');
      const isBoard = token === BOARD_TOKEN;
      const params = raw ? JSON.parse(raw) : {};
      onCall(method, params, token);
      let result;
      if (method === 'getMe') {
        result = isBoard
          ? { id: BOARD_ID, is_bot: true, username: 'mock_board_bot' }
          : { id: CONTROL_ID, is_bot: true, username: 'mock_control_bot' };
      } else if (method === 'getUpdates') {
        if (isBoard && !sentJoin) {
          sentJoin = true;
          result = [{
            update_id: 5001,
            chat_join_request: {
              chat: { id: CHAT_ID, type: 'supergroup', title: 'E2E Chat' },
              from: { id: 555, first_name: 'Ada', is_bot: false },
              user_chat_id: 555,
              date: Math.floor(NOW / 1000),
            },
          }];
        } else {
          await new Promise((r) => setTimeout(r, 100));
          result = [];
        }
      } else result = { message_id: 1 };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('end to end: join request is recorded, DM sent, nothing approved, clean shutdown', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-e2e-'));
  const dbFile = path.join(dir, 'bot.sqlite');

  // Seed the destination the mock join request refers to.
  const seed = await openDb({ databasePath: dbFile });
  await migrate(seed, { databasePath: dbFile });
  await createDestination(seed, 1, { chatId: String(CHAT_ID), title: 'E2E Chat', maxDestinations: 5 });
  // Board 1's bot token, stored encrypted the way the panel stores it.
  seed.raw.prepare(`UPDATE boards SET token_enc = ?, token_hint = ?, telegram_id = ?, username = ?, status = 'active'
                    WHERE board_no = 1`)
    .run(encryptSecret(deriveKey(SECRET), BOARD_TOKEN), tokenHint(BOARD_TOKEN), String(BOARD_ID), 'mock_board_bot');
  seed.raw.prepare("UPDATE destinations SET welcome_text = 'Hi {first_name}, {chat_title} request is pending.' WHERE chat_id = ?")
    .run(String(CHAT_ID));
  seed.close();

  const calls = [];
  const mock = await startMockTelegram((method, params) => calls.push({ method, params }));
  const { port } = mock.address();

  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      BOT_TOKEN: TOKEN,
      BOT_SECRET_KEY: SECRET,
      ADMIN_ID,
      // Empty values stop bootstrap.js from loading a real DATABASE_URL or BOT_TOKEN from a
      // .env file on the server. Without this, the test writes into the production database.
      DATABASE_URL: '',
      DATABASE_PATH: dbFile,
      HEALTH_PORT: '0',
      LOG_LEVEL: 'warn',
      TELEGRAM_API_BASE: `http://127.0.0.1:${port}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });

  try {
    // Wait up to 15 s for the DM.
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !calls.some((c) => c.method === 'sendMessage')) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const dm = calls.find((c) => c.method === 'sendMessage');
    assert.ok(dm, `no DM sent. stderr: ${stderr}`);
    assert.equal(String(dm.params.chat_id), '555');
    assert.match(dm.params.text, /Hi Ada, E2E Chat request is pending/);
  } finally {
    child.kill('SIGTERM');
    const code = await new Promise((resolve) => {
      const t = setTimeout(() => { child.kill('SIGKILL'); resolve('killed'); }, 10000);
      child.on('exit', (c) => { clearTimeout(t); resolve(c); });
    });
    mock.close();
    assert.equal(code, 0, `expected clean exit, got ${code}. stderr: ${stderr}`);
  }

  const methods = calls.map((c) => c.method);
  assert.ok(methods.includes('getMe'));
  assert.ok(methods.includes('deleteWebhook'));
  assert.ok(!methods.includes('approveChatJoinRequest'), 'never approves');
  assert.ok(!methods.includes('declineChatJoinRequest'), 'never declines');

  const check = await openDb({ databasePath: dbFile });
  const row = check.raw.prepare('SELECT dm_status, dm_reason FROM join_requests').get();
  assert.equal(row.dm_status, 'sent');
  assert.equal(row.dm_reason, 'delivered');
  const processed = check.raw.prepare('SELECT COUNT(*) AS n FROM processed_updates_by_bot').get().n;
  assert.equal(processed, 1);
  check.close();
  assert.ok(existsSync(dbFile));
});
