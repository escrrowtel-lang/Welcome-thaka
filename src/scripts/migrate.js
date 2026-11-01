// Applies pending database migrations without starting the bot.
//   node src/scripts/migrate.js            # apply
//   node src/scripts/migrate.js --status   # show status only
import '../bootstrap.js';
import { openDatabase, pendingMigrations, currentSchemaVersion, migrate } from '../db/database.js';

const databasePath = (process.env.DATABASE_PATH ?? '').trim() || './data/bot.sqlite';
const statusOnly = process.argv.includes('--status');

const db = openDatabase(databasePath);
const pending = pendingMigrations(db);
console.log(`Database: ${databasePath}`);
console.log(`Current schema version: ${currentSchemaVersion(db)}`);
console.log(`Pending migrations: ${pending.length}`);

if (statusOnly || pending.length === 0) {
  db.close();
  process.exit(0);
}

const result = migrate(db, { databasePath });
if (result.backupPath) console.log(`Backup written: ${result.backupPath}`);
console.log(`Applied versions: ${result.applied.join(', ')}`);
console.log(`Schema version now: ${currentSchemaVersion(db)}`);
db.close();
