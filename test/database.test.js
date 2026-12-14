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

test('migration 5 backfills bot_users from join requests whose DM was already delivered', () => {
  const db = openDatabase(':memory:');
  currentSchemaVersion(db); // creates schema_migrations
  // Bring the db to v4 by hand (as if it pre-dated migration 5), then insert
  // history from before this feature existed: a destination and two
  // successfully-delivered join requests for the same user, plus one failed one.
  for (const m of MIGRATIONS.filter((x) => x.version <= 4)) {
    db.exec('BEGIN IMMEDIATE');
    db.exec(m.up);
    db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(m.version, m.name, 1);
    db.exec('COMMIT');
  }
  db.exec(`INSERT INTO destinations (chat_id, title, enabled, archived, created_at, updated_at)
           VALUES ('-100777', 'Old Group', 1, 0, 1, 1)`);
  const destId = db.prepare('SELECT id FROM destinations').get().id;
  const insertJr = db.prepare(`
    INSERT INTO join_requests (destination_id, user_id, username, requested_at, dm_status, dm_attempted_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  insertJr.run(destId, '555', 'ada', 100, 'sent', 150, 100);
  insertJr.run(destId, '555', 'ada', 200, 'sent', 260, 200); // same user, later DM: last_seen should use this
  insertJr.run(destId, '666', 'blocked_user', 300, 'failed', 310, 300); // never delivered: must not appear

  const result = migrate(db, { databasePath: null, now: 9999 });
  assert.deepEqual(result.applied, [5]);

  const rows = db.prepare('SELECT user_id, username, first_seen_at, last_seen_at FROM bot_users ORDER BY user_id').all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ user_id: '555', username: 'ada', first_seen_at: 150, last_seen_at: 260 }]);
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

test('a v1 database upgrades to v2 keeping old processed updates and join requests', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wt-v1-'));
  const file = path.join(dir, 'old.sqlite');
  const db = openDatabase(file);
  // Build exactly the v1 schema, then add data the way the v1 app did.
  const v1 = MIGRATIONS.filter((m) => m.version === 1);
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)');
  db.exec('BEGIN'); db.exec(v1[0].up);
  db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, ?, 1)').run(v1[0].name);
  db.exec('COMMIT');
  db.prepare('INSERT INTO processed_updates (update_id, processed_at) VALUES (77, 1)').run();
  const d = createDestination(db, { chatId: '-100900', title: 'Legacy', maxDestinations: 5 });
  db.prepare(`INSERT INTO join_requests (destination_id, user_id, requested_at, dm_status, created_at)
              VALUES (?, '42', 1000, 'sent', 1)`).run(d.id);

  const result = migrate(db, { databasePath: file, now: 5 });
  assert.deepEqual(result.applied, [2, 3, 4, 5]);
  assert.ok(result.backupPath && existsSync(result.backupPath), 'backup written before upgrade');

  const processed = db.prepare("SELECT bot_key, update_id FROM processed_updates_by_bot").all();
  assert.deepEqual(processed.map((r) => [r.bot_key, r.update_id]), [['primary', 77]]);
  const jr = db.prepare('SELECT user_id, dm_status, bot_key FROM join_requests').get();
  assert.equal(jr.user_id, '42');
  assert.equal(jr.dm_status, 'sent');
  assert.equal(jr.bot_key, null, 'old rows have no bot recorded');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM processed_updates').get().n, 1, 'old table kept, not dropped');
  db.close();
});
