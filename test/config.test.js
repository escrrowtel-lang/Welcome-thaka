import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, ConfigError, MAX_DESTINATIONS } from '../src/config.js';
import { TOKEN } from './helpers.js';

const base = { BOT_TOKEN: TOKEN, ADMIN_ID: '424242' };

test('valid minimal config gets safe defaults', async () => {
  const c = loadConfig(base);
  assert.equal(c.adminId, '424242');
  assert.equal(c.databasePath, './data/bot.sqlite');
  assert.equal(c.healthHost, '127.0.0.1');
  assert.equal(c.maxDestinations, MAX_DESTINATIONS);
  assert.equal(c.maxDestinations, 5);
  assert.equal(c.backupChannelId, null);
  assert.ok(Object.isFrozen(c));
});

test('ADMIN_ID must be numeric', async () => {
  for (const bad of ['', 'alice', '@alice', '12.5', '-5', '0']) {
    assert.throws(() => loadConfig({ ...base, ADMIN_ID: bad }), ConfigError, `accepted ${bad}`);
  }
});

test('BOT_TOKEN is required and must look like a token', async () => {
  assert.throws(() => loadConfig({ ADMIN_ID: '1' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, BOT_TOKEN: 'not-a-token' }), ConfigError);
});

test('backup channel accepts numeric IDs and usernames only', async () => {
  assert.equal(loadConfig({ ...base, BACKUP_CHANNEL_ID: '-1001234567890' }).backupChannelId, '-1001234567890');
  assert.equal(loadConfig({ ...base, BACKUP_CHANNEL_ID: '@backup_store' }).backupChannelId, '@backup_store');
  assert.throws(() => loadConfig({ ...base, BACKUP_CHANNEL_ID: 'https://t.me/x' }), ConfigError);
});

test('numeric ranges are enforced', async () => {
  assert.throws(() => loadConfig({ ...base, BROADCAST_PER_SECOND: '99' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, HEALTH_PORT: 'abc' }), ConfigError);
  assert.equal(loadConfig({ ...base, HEALTH_PORT: '0' }).healthPort, 0);
});

test('error lists every problem at once', async () => {
  try {
    loadConfig({});
    assert.fail('expected ConfigError');
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    assert.equal(err.problems.length, 2);
  }
});
