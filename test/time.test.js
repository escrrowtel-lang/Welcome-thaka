import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kolkataDayStart, statsWindows, DAY_MS, formatKolkata } from '../src/time.js';

test('Kolkata midnight is 18:30 UTC of the previous day', async () => {
  // 2026-11-01 00:00 IST == 2026-10-31 18:30 UTC
  const expected = Date.UTC(2026, 9, 31, 18, 30);
  assert.equal(kolkataDayStart(Date.UTC(2026, 10, 1, 6, 0)), expected);
});

test('an instant just before IST midnight belongs to the previous Kolkata day', async () => {
  const justBefore = Date.UTC(2026, 9, 31, 18, 29, 59); // 23:59:59 IST on Oct 31
  assert.equal(kolkataDayStart(justBefore), Date.UTC(2026, 9, 30, 18, 30));
  const justAfter = Date.UTC(2026, 9, 31, 18, 30, 0); // 00:00:00 IST on Nov 1
  assert.equal(kolkataDayStart(justAfter), Date.UTC(2026, 9, 31, 18, 30));
});

test('statistics windows are half-open and cover the right days', async () => {
  const now = Date.UTC(2026, 10, 1, 6, 0);
  const w = statsWindows(now);
  const todayStart = Date.UTC(2026, 9, 31, 18, 30);
  assert.equal(w.today.from, todayStart);
  assert.equal(w.yesterday.from, todayStart - DAY_MS);
  assert.equal(w.yesterday.to, todayStart);
  assert.equal(w.last7.from, todayStart - 6 * DAY_MS, 'last 7 days includes today and six days before');
  assert.equal(w.lifetime.from, 0);
});

test('formatKolkata renders IST', async () => {
  assert.match(formatKolkata(Date.UTC(2026, 10, 1, 6, 0)), /IST$/);
  assert.equal(formatKolkata(NaN), 'unknown');
});
