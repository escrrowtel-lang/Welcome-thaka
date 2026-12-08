import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from './helpers.js';
import {
  createDestination, archiveDestination, updateDestination, listActive, countActive,
  LimitReachedError, DuplicateDestinationError,
} from '../src/db/repositories/destinations.js';

const make = async (db, n) => createDestination(db, 1, { chatId: `-100${n}`, title: `Chat ${n}`, maxDestinations: 5 });

test('exactly five destinations can be active; the sixth is refused', async () => {
  const db = await memoryDb();
  for (let i = 1; i <= 5; i += 1) await make(db, i);
  assert.equal(await countActive(db, 1), 5);
  await assert.rejects(() => make(db, 6), LimitReachedError);
  assert.equal(await countActive(db, 1), 5);
});

test('duplicate active chats are refused', async () => {
  const db = await memoryDb();
  await make(db, 1);
  await assert.rejects(() => make(db, 1), DuplicateDestinationError);
});

test('removing a destination frees its slot and keeps the row for history', async () => {
  const db = await memoryDb();
  const ids = [];
  for (const i of [1, 2, 3, 4, 5]) ids.push((await make(db, i)).id);
  await archiveDestination(db, ids[0]);
  assert.equal(await countActive(db, 1), 4);
  const replacement = await make(db, 6);
  assert.ok(replacement.id > 0);
  assert.equal(await countActive(db, 1), 5);
  const archived = db.raw.prepare('SELECT archived FROM destinations WHERE id = ?').get(ids[0]);
  assert.equal(archived.archived, 1, 'archived row is kept');
  // A chat archived earlier can be added again once there is room.
  await archiveDestination(db, ids[1]);
  assert.equal((await make(db, 1)).archived, 0);
});

test('only whitelisted columns can be updated', async () => {
  const db = await memoryDb();
  const d = await make(db, 1);
  await assert.rejects(() => updateDestination(db, d.id, { chat_id: 'hacked' }), /not editable/);
  const updated = await updateDestination(db, d.id, { welcome_text: 'Hi', enabled: false });
  assert.equal(updated.welcome_text, 'Hi');
  assert.equal(updated.enabled, 0);
});

test('listActive excludes archived destinations and keeps order', async () => {
  const db = await memoryDb();
  const a = await make(db, 1);
  await make(db, 2);
  await archiveDestination(db, a.id);
  assert.deepEqual((await listActive(db, 1)).map((d) => d.title), ['Chat 2']);
});
