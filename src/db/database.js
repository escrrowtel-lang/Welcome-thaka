// SQLite storage using Node's built-in node:sqlite module (Node 22.13+), so no
// native addon or npm package is needed. The database is a single file on the VPS.

import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { MIGRATIONS } from './migrations.js';

export function openDatabase(file) {
  if (file !== ':memory:') {
    mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  }
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = NORMAL;
  `);
  return db;
}

export function currentSchemaVersion(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  )`);
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get();
  return Number(row.v);
}

export function pendingMigrations(db) {
  const current = currentSchemaVersion(db);
  return MIGRATIONS.filter((m) => m.version > current);
}

/**
 * Applies pending migrations in order. Each runs in its own transaction.
 * If a database file exists and migrations are pending, a copy is written
 * next to it first so the operator can roll back.
 * @returns {{applied: number[], backupPath: string | null}}
 */
export function migrate(db, { databasePath = null, now = Date.now() } = {}) {
  const pending = pendingMigrations(db);
  if (pending.length === 0) return { applied: [], backupPath: null };

  // Back up only an existing database being upgraded (version > 0), not a brand-new file.
  const existingVersion = currentSchemaVersion(db);
  let backupPath = null;
  if (existingVersion > 0 && databasePath && databasePath !== ':memory:' && existsSync(databasePath)) {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    backupPath = `${databasePath}.bak-${now}`;
    copyFileSync(databasePath, backupPath);
  }

  const applied = [];
  for (const migration of pending) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migration.up);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, now);
      db.exec('COMMIT');
      applied.push(migration.version);
    } catch (err) {
      db.exec('ROLLBACK');
      throw new Error(`Migration ${migration.version} (${migration.name}) failed: ${err.message}`);
    }
  }
  return { applied, backupPath };
}

/** Runs `fn` inside BEGIN IMMEDIATE / COMMIT, rolling back on error. */
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
