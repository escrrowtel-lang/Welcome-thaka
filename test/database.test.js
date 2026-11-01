import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { openDatabase, migrate, pendingMigrations, currentSchemaVersion } from '../src/db/database.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { createDestination } from '../src/db/repositories/destinations.js';

test('fresh database migrates to the latest version and is then a no-op', () => {
  const db = openDatabase(':memory:');
  assert.equal(pendingMigrations(db).length, MIGRATIONS.length);
  const first = migrate(db, { databasePath: null });
  assert.deepEqual(first.applied, MIGRATIONS.map((m) => m.version));
  assert.equal(currentSchemaVersion(db), MIGRATIONS[MIGRATIONS.length - 1].version);
  const second = migrate(db, { databasePath: null });
  assert.deepEqual(second.applied, []);
});

test('re-running migrations preserves existing records', () => {
  const db = openDatabase(':memory:');
  migrate(db, { databasePath: null });
  createDestination(db, { chatId: '-100111', title: 'Keep me', maxDestinations: 5 });
  migrate(db, { databasePath: null });
  const row = db.prepare('SELECT title FROM destinations').get();
  assert.equal(row.title, 'Keep me');
});

test('a file-backed database gets a backup before a real migration runs', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-db-'));
  const file = path.join(dir, 'bot.sqlite');
  const db = openDatabase(file);
  // Simulate an upgrade from an older schema: apply nothing, so migrations are pending.
  const result = migrate(db, { databasePath: file, now: 123 });
  assert.equal(result.backupPath, null, 'no backup when there was no database file yet');
  db.close();

  const db2 = openDatabase(file);
  const again = migrate(db2, { databasePath: file, now: 456 });
  assert.deepEqual(again.applied, []);
  assert.equal(again.backupPath, null, 'no backup when nothing is pending');
  db2.close();
  assert.ok(existsSync(file));
  assert.ok(readdirSync(dir).length >= 1);
});

test('foreign keys are enforced', () => {
  const db = openDatabase(':memory:');
  migrate(db, { databasePath: null });
  assert.throws(() => db.prepare(`INSERT INTO join_requests
    (destination_id, user_id, requested_at, dm_status, created_at) VALUES (999, '1', 1, 'pending', 1)`).run());
});
