import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from './helpers.js';
import {
  createDestination, archiveDestination, updateDestination, listActive, countActive,
  LimitReachedError, DuplicateDestinationError,
} from '../src/db/repositories/destinations.js';

const make = (db, n) => createDestination(db, { chatId: `-100${n}`, title: `Chat ${n}`, maxDestinations: 5 });

test('exactly five destinations can be active; the sixth is refused', () => {
  const db = memoryDb();
  for (let i = 1; i <= 5; i += 1) make(db, i);
  assert.equal(countActive(db), 5);
  assert.throws(() => make(db, 6), LimitReachedError);
  assert.equal(countActive(db), 5);
});

test('duplicate active chats are refused', () => {
  const db = memoryDb();
  make(db, 1);
  assert.throws(() => make(db, 1), DuplicateDestinationError);
});

test('removing a destination frees its slot and keeps the row for history', () => {
  const db = memoryDb();
  const ids = [1, 2, 3, 4, 5].map((i) => make(db, i).id);
  archiveDestination(db, ids[0]);
  assert.equal(countActive(db), 4);
  const replacement = make(db, 6);
  assert.ok(replacement.id > 0);
  assert.equal(countActive(db), 5);
  const archived = db.prepare('SELECT archived FROM destinations WHERE id = ?').get(ids[0]);
  assert.equal(archived.archived, 1, 'archived row is kept');
  // A chat archived earlier can be added again once there is room.
  archiveDestination(db, ids[1]);
  assert.equal(make(db, 1).archived, 0);
});

test('only whitelisted columns can be updated', () => {
  const db = memoryDb();
  const d = make(db, 1);
  assert.throws(() => updateDestination(db, d.id, { chat_id: 'hacked' }), /not editable/);
  const updated = updateDestination(db, d.id, { welcome_text: 'Hi', enabled: false });
  assert.equal(updated.welcome_text, 'Hi');
  assert.equal(updated.enabled, 0);
});

test('listActive excludes archived destinations and keeps order', () => {
  const db = memoryDb();
  const a = make(db, 1);
  make(db, 2);
  archiveDestination(db, a.id);
  assert.deepEqual(listActive(db).map((d) => d.title), ['Chat 2']);
});
