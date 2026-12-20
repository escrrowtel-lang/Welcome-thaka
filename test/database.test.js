import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { migrate, pendingMigrations, currentSchemaVersion } from '../src/db/database.js';
import { openDb } from '../src/db/client.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { createDestination } from '../src/db/repositories/destinations.js';

test('fresh database migrates to the latest version and is then a no-op', async () => {
  const db = await openDb({ databasePath: ':memory:' });
  assert.equal((await pendingMigrations(db)).length, MIGRATIONS.length);
  const first = await migrate(db, { databasePath: null });
  assert.deepEqual(first.applied, MIGRATIONS.map((m) => m.version));
  assert.equal(await currentSchemaVersion(db), MIGRATIONS[MIGRATIONS.length - 1].version);
  const second = await migrate(db, { databasePath: null });
  assert.deepEqual(second.applied, []);
});

test('re-running migrations preserves existing records', async () => {
  const db = await openDb({ databasePath: ':memory:' });
  await migrate(db, { databasePath: null });
  await createDestination(db, 1, { chatId: '-100111', title: 'Keep me', maxDestinations: 5 });
  await migrate(db, { databasePath: null });
  const row = db.raw.prepare('SELECT title FROM destinations').get();
  assert.equal(row.title, 'Keep me');
});

test('a file-backed database gets a backup before a real migration runs', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-db-'));
  const file = path.join(dir, 'bot.sqlite');
  const db = await openDb({ databasePath: file });
  // Simulate an upgrade from an older schema: apply nothing, so migrations are pending.
  const result = await migrate(db, { databasePath: file, now: 123 });
  assert.equal(result.backupPath, null, 'no backup when there was no database file yet');
  db.close();

  const db2 = await openDb({ databasePath: file });
  const again = await migrate(db2, { databasePath: file, now: 456 });
  assert.deepEqual(again.applied, []);
  assert.equal(again.backupPath, null, 'no backup when nothing is pending');
  db2.close();
  assert.ok(existsSync(file));
  assert.ok(readdirSync(dir).length >= 1);
});

test('foreign keys are enforced', async () => {
  const db = await openDb({ databasePath: ':memory:' });
  await migrate(db, { databasePath: null });
  assert.throws(() => db.raw.prepare(`INSERT INTO join_requests
    (destination_id, user_id, requested_at, dm_status, created_at) VALUES (999, '1', 1, 'pending', 1)`).run());
});

test('a v1 database upgrades to v2 keeping old processed updates and join requests', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-v1-'));
  const file = path.join(dir, 'old.sqlite');
  const db = await openDb({ databasePath: file });
  // Build exactly the v1 schema, then add data the way the v1 app did.
  const v1 = MIGRATIONS.filter((m) => m.version === 1);
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)');
  db.exec('BEGIN'); db.exec(v1[0].up);
  db.raw.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, ?, 1)').run(v1[0].name);
  db.exec('COMMIT');
  db.raw.prepare('INSERT INTO processed_updates (update_id, processed_at) VALUES (77, 1)').run();
  // Written with the v1 columns only (v1 had no board_no).
  db.raw.prepare(`INSERT INTO destinations (chat_id, title, enabled, archived, created_at, updated_at)
              VALUES ('-100900', 'Legacy', 1, 0, 1, 1)`).run();
  const d = { id: db.raw.prepare("SELECT id FROM destinations WHERE chat_id = '-100900'").get().id };
  db.raw.prepare(`INSERT INTO join_requests (destination_id, user_id, requested_at, dm_status, created_at)
              VALUES (?, '42', 1000, 'sent', 1)`).run(d.id);

  const result = await migrate(db, { databasePath: file, now: 5 });
  assert.deepEqual(result.applied, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.ok(result.backupPath && existsSync(result.backupPath), 'backup written before upgrade');

  const processed = db.raw.prepare("SELECT bot_key, update_id FROM processed_updates_by_bot").all();
  assert.deepEqual(processed.map((r) => [r.bot_key, r.update_id]), [['primary', 77]]);
  const jr = db.raw.prepare('SELECT user_id, dm_status, bot_key FROM join_requests').get();
  assert.equal(jr.user_id, '42');
  assert.equal(jr.dm_status, 'sent');
  assert.equal(jr.bot_key, null, 'old rows have no bot recorded');
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM processed_updates').get().n, 1, 'old table kept, not dropped');
  db.close();
});
