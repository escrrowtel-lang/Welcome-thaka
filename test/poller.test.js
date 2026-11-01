import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runPolling, ALLOWED_UPDATES } from '../src/bot/poller.js';
import { silentLogger, apiError } from './helpers.js';
import { TelegramNetworkError } from '../src/telegram/client.js';

test('offsets advance per update and the loop stops on abort', async () => {
  const controller = new AbortController();
  const offsets = [];
  const handled = [];
  let calls = 0;
  const api = {
    async call(method, params) {
      assert.equal(method, 'getUpdates');
      assert.deepEqual(params.allowed_updates, ALLOWED_UPDATES);
      assert.ok(ALLOWED_UPDATES.includes('chat_join_request'));
      calls += 1;
      if (calls === 1) return [{ update_id: 10 }, { update_id: 11 }];
      controller.abort();
      return [];
    },
  };
  let currentOffset = 0;
  await runPolling({
    api,
    handle: async (u) => { handled.push(u.update_id); },
    getOffset: () => currentOffset,
    setOffset: (o) => { currentOffset = o; offsets.push(o); },
    logger: silentLogger,
    signal: controller.signal,
  });
  assert.deepEqual(handled, [10, 11]);
  assert.deepEqual(offsets, [11, 12]);
});

test('network failures back off and recover; one bad update does not block the rest', async () => {
  const controller = new AbortController();
  const waits = [];
  const states = [];
  const handled = [];
  let calls = 0;
  const api = {
    async call() {
      calls += 1;
      if (calls === 1) throw new TelegramNetworkError('getUpdates', 'timeout');
      if (calls === 2) throw apiError('getUpdates', 409, 'Conflict: terminated by other getUpdates request');
      if (calls === 3) return [{ update_id: 1 }, { update_id: 2 }];
      controller.abort();
      return [];
    },
  };
  await runPolling({
    api,
    handle: async (u) => {
      if (u.update_id === 1) throw new Error('boom');
      handled.push(u.update_id);
    },
    getOffset: () => 0,
    setOffset: () => {},
    logger: silentLogger,
    signal: controller.signal,
    onPoll: (s) => states.push(s.ok),
    sleep: async (ms) => { waits.push(ms); },
  });
  assert.deepEqual(waits, [1000, 2000]);
  assert.deepEqual(handled, [2]);
  assert.deepEqual(states, [false, false, true, true].slice(0, states.length));
});
