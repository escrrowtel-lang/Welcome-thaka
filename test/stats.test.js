import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, NOW } from './helpers.js';
import { buildStats } from '../src/services/stats.js';
import { insertJoinRequestIfNew, setDmResult } from '../src/db/repositories/joinRequests.js';
import { createDestination } from '../src/db/repositories/destinations.js';

// IST day boundaries for NOW (2026-11-01 11:30 IST): today starts 2026-11-01 00:00 IST.
const ist = (y, m, d, h = 0, min = 0) => Date.UTC(y, m - 1, d, h, min) - (5 * 60 + 30) * 60000;

test('requests are bucketed into Kolkata days, including around midnight', async () => {
  const db = await memoryDb();
  const d = await createDestination(db, 1, { chatId: '-1', title: 'A', maxDestinations: 5 });
  const add = async (at, user, status = 'sent') => {
    await insertJoinRequestIfNew(db, 1, { destinationId: d.id, userId: user, requestedAt: at, now: at });
    const row = db.raw.prepare('SELECT id FROM join_requests WHERE user_id = ? AND requested_at = ?').get(String(user), at);
    await setDmResult(db, row.id, { status, now: at });
  };
  await add(ist(2026, 11, 1, 0, 1), 1);        // today, one minute after midnight
  await add(ist(2026, 11, 1, 9, 0), 2, 'failed'); // today
  await add(ist(2026, 10, 31, 23, 59), 3);      // yesterday, one minute before midnight
  await add(ist(2026, 10, 26, 12, 0), 4);       // within last 7 days
  await add(ist(2026, 10, 20, 12, 0), 5);       // older: lifetime only

  const s = await buildStats(db, 1, NOW);
  assert.equal(s.overall.today.requests, 2);
  assert.equal(s.overall.today.dmSent, 1);
  assert.equal(s.overall.today.dmFailed, 1);
  assert.equal(s.overall.yesterday.requests, 1);
  assert.equal(s.overall.last7.requests, 4);
  assert.equal(s.overall.lifetime.requests, 5);
  assert.equal(s.destinations[0].stats.today.requests, 2);
});

test('duplicate inserts do not inflate counts', async () => {
  const db = await memoryDb();
  const d = await createDestination(db, 1, { chatId: '-1', title: 'A', maxDestinations: 5 });
  const at = ist(2026, 11, 1, 8, 0);
  assert.equal(await insertJoinRequestIfNew(db, 1, { destinationId: d.id, userId: 9, requestedAt: at }), true);
  assert.equal(await insertJoinRequestIfNew(db, 1, { destinationId: d.id, userId: 9, requestedAt: at }), false);
  assert.equal((await buildStats(db, 1, NOW)).overall.lifetime.requests, 1);
});
