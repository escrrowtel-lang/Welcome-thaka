// Applies pending database migrations without starting the bot.
//   node src/scripts/migrate.js            # apply (SQLite only; Supabase migrations run in Supabase)
//   node src/scripts/migrate.js --status   # show status only
import '../bootstrap.js';
import { openDb } from '../db/client.js';
import { pendingMigrations, currentSchemaVersion, migrate } from '../db/database.js';

const databaseUrl = (process.env.DATABASE_URL ?? '').trim() || null;
const databasePath = (process.env.DATABASE_PATH ?? '').trim() || './data/bot.sqlite';
const statusOnly = process.argv.includes('--status');

const db = await openDb({ databaseUrl, databasePath });
const target = databaseUrl ? 'Supabase (Postgres)' : databasePath;
const pending = await pendingMigrations(db);
console.log(`Database: ${target}`);
console.log(`Current schema version: ${await currentSchemaVersion(db)}`);
console.log(`Pending migrations: ${pending.length}`);

if (statusOnly || pending.length === 0) {
  await db.close();
  process.exit(0);
}

const result = await migrate(db, { databasePath });
if (result.backupPath) console.log(`Backup written: ${result.backupPath}`);
console.log(`Applied versions: ${result.applied.join(', ')}`);
console.log(`Schema version now: ${await currentSchemaVersion(db)}`);
await db.close();
