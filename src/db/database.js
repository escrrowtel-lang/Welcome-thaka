// Schema versioning for both backends.
//
// SQLite: migrations.js is applied here, in order, and a backup file is written
// before any upgrade of an existing database.
//
// Postgres (Supabase): the schema is created by SQL migrations applied to the
// project (see the `welcome_thaka` schema). This module only checks the version.
// If the code expects a newer version than the database has, startup fails with a
// clear message instead of running against a mismatched schema.

import { copyFileSync, existsSync } from 'node:fs';
import { MIGRATIONS } from './migrations.js';

export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export async function currentSchemaVersion(db) {
  if (db.dialect === 'sqlite') {
    await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    )`);
  }
  const row = await db.get('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations');
  return Number(row?.v ?? 0);
}

export async function pendingMigrations(db) {
  const current = await currentSchemaVersion(db);
  return MIGRATIONS.filter((m) => m.version > current);
}

/**
 * Applies pending SQLite migrations in order. Each runs in its own transaction.
 * Postgres is never migrated here; it only reports a mismatch.
 * @returns {Promise<{applied: number[], backupPath: string | null}>}
 */
export async function migrate(db, { databasePath = null, now = Date.now() } = {}) {
  const pending = await pendingMigrations(db);
  if (db.dialect === 'postgres') {
    if (pending.length > 0) {
      throw new Error(`Postgres schema is at version ${await currentSchemaVersion(db)}; code needs ${LATEST_VERSION}. Apply the missing migration in Supabase first.`);
    }
    return { applied: [], backupPath: null };
  }
  if (pending.length === 0) return { applied: [], backupPath: null };

  // Back up only an existing database being upgraded (version > 0), not a brand-new file.
  const existingVersion = await currentSchemaVersion(db);
  let backupPath = null;
  if (existingVersion > 0 && databasePath && databasePath !== ':memory:' && existsSync(databasePath)) {
    await db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    backupPath = `${databasePath}.bak-${now}`;
    copyFileSync(databasePath, backupPath);
  }

  const applied = [];
  for (const migration of pending) {
    try {
      await db.transaction(async (tx) => {
        await tx.exec(migration.up);
        await tx.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          [migration.version, migration.name, now]);
      });
      applied.push(migration.version);
    } catch (err) {
      throw new Error(`Migration ${migration.version} (${migration.name}) failed: ${err.message}`);
    }
  }
  return { applied, backupPath };
}
