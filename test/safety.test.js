// Repository-wide safety checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testConfig } from './helpers.js';
import { createHealthServer } from '../src/health.js';
import { memoryDb, TOKEN } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

test('source never calls approveChatJoinRequest or declineChatJoinRequest', async () => {
  for (const file of walk(path.join(root, 'src'))) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!/approveChatJoinRequest|declineChatJoinRequest/.test(text), `forbidden call found in ${file}`);
  }
});

test('no bot token or credential is hard-coded in committed files', async () => {
  const files = [...walk(path.join(root, 'src')), path.join(root, '.env.example'), path.join(root, 'README.md')];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes(TOKEN), `test token leaked into ${file}`);
    assert.ok(!/\b\d{8,10}:AA[A-Za-z0-9_-]{30,}/.test(text), `token-like string in ${file}`);
  }
});

test('health endpoint reports status without secrets or user data', async () => {
  const db = await memoryDb();
  const state = { polling: 'ok', lastPollOkAt: Date.now(), lastPollError: null, broadcastRunning: () => false };
  const server = createHealthServer({ host: '127.0.0.1', port: 0, state, db });
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const ok = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(ok.status, 200);
    const body = await ok.text();
    assert.match(body, /"status":"ok"/);
    assert.ok(!body.includes(TOKEN));
    const missing = await fetch(`http://127.0.0.1:${port}/nope`);
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('configuration template exists and contains no real values', async () => {
  const env = readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const key of ['BOT_TOKEN=', 'ADMIN_ID=', 'BACKUP_CHANNEL_ID=', 'DATABASE_PATH=', 'HEALTH_PORT=']) {
    assert.ok(env.includes(key), `missing ${key}`);
  }
  assert.ok(!/BOT_TOKEN=\d/.test(env));
  assert.ok(!/ADMIN_ID=\d/.test(env));
  testConfig(); // the test helper config is valid
});
