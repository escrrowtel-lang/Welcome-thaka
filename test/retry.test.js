import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retryWithBackoff } from '../src/db/retry.js';

// A fake sleep that resolves immediately but still records the delay it was
// asked for, so tests run instantly without waiting on real timers.
function fakeSleep(record) {
  return (ms) => {
    record.push(ms);
    return Promise.resolve();
  };
}

test('succeeds on the first try without retrying', async () => {
  const sleeps = [];
  let calls = 0;
  const result = await retryWithBackoff(async () => {
    calls += 1;
    return 'ok';
  }, { sleep: fakeSleep(sleeps) });
  assert.equal(result, 'ok');
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

test('retries on failure and succeeds once the operation recovers', async () => {
  const sleeps = [];
  const retries = [];
  let calls = 0;
  const result = await retryWithBackoff(async () => {
    calls += 1;
    if (calls < 3) throw new Error(`fail ${calls}`);
    return 'recovered';
  }, {
    attempts: 5,
    delaysMs: [10, 20, 30],
    sleep: fakeSleep(sleeps),
    onRetry: (err, attempt, delayMs) => retries.push({ message: err.message, attempt, delayMs }),
  });
  assert.equal(result, 'recovered');
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [10, 20]);
  assert.deepEqual(retries, [
    { message: 'fail 1', attempt: 1, delayMs: 10 },
    { message: 'fail 2', attempt: 2, delayMs: 20 },
  ]);
});

test('throws the last error once every attempt is exhausted, and never silently gives up early', async () => {
  const sleeps = [];
  let calls = 0;
  await assert.rejects(
    () => retryWithBackoff(async () => {
      calls += 1;
      throw new Error(`fail ${calls}`);
    }, { attempts: 3, delaysMs: [1, 2], sleep: fakeSleep(sleeps) }),
    /fail 3/,
  );
  assert.equal(calls, 3, 'it must try exactly `attempts` times, no more and no less');
  assert.deepEqual(sleeps, [1, 2], 'it waits between attempts but not after the last one');
});

test('a single attempt means no retrying at all', async () => {
  let calls = 0;
  await assert.rejects(
    () => retryWithBackoff(async () => {
      calls += 1;
      throw new Error('boom');
    }, { attempts: 1 }),
    /boom/,
  );
  assert.equal(calls, 1);
});

test('reuses the last configured delay once attempts exceed the delay list', async () => {
  const sleeps = [];
  let calls = 0;
  await assert.rejects(
    () => retryWithBackoff(async () => {
      calls += 1;
      throw new Error('boom');
    }, { attempts: 5, delaysMs: [100], sleep: fakeSleep(sleeps) }),
    /boom/,
  );
  assert.deepEqual(sleeps, [100, 100, 100, 100]);
});
