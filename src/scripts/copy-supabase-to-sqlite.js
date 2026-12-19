// One-off, SAFE data copy: Postgres (Supabase) -> a NEW local SQLite file.
//
//   - READS from Supabase only. Never writes, updates, or deletes anything there.
//   - WRITES only to a brand-new SQLite file (default: ./data/bot-from-supabase.sqlite).
//     It never touches an existing ./data/bot.sqlite or any other file.
//   - Safe to re-run: it recreates the target file fresh each run.
//
// Usage:
//   DATABASE_URL=postgres://...  node src/scripts/copy-supabase-to-sqlite.js [outPath]
//
// The Supabase connection has been flaky (intermittent packet loss), so this
// retries hard and for a long time rather than giving up after a few seconds.
import '../bootstrap.js';
import { existsSync, unlinkSync } from 'node:fs';
import { openDb } from '../db/client.js';
import { migrate } from '../db/database.js';
import { retryWithBackoff } from '../db/retry.js';

const databaseUrl = (process.env.DATABASE_URL ?? '').trim() || null;
const schema = process.env.DATABASE_SCHEMA?.trim() || 'welcome_thaka';
const outPath = process.argv[2] || './data/bot-from-supabase.sqlite';

if (!databaseUrl) {
  console.error('DATABASE_URL is not set. This script copies FROM Supabase, so it needs the Supabase connection string.');
  process.exit(1);
}

console.log(`Source: Supabase Postgres, schema "${schema}"`);
console.log(`Target: ${outPath} (fresh file; existing data elsewhere is untouched)`);

console.log('Connecting to Supabase (retrying for up to ~20 minutes if the network is flaky)...');
// openDb() for Postgres only builds a connection pool object; it does not
// actually open a socket. The retry has to wrap the first real query instead,
// or it "succeeds" instantly without ever having proven the network works.
const pg = await openDb({ databaseUrl });
const tablesResult = await retryWithBackoff(
  () => pg.all(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = ? AND table_type = 'BASE TABLE' AND table_name <> 'schema_migrations'
     ORDER BY table_name`,
    [schema],
  ),
  {
    attempts: 80,
    delaysMs: [3000, 5000, 10000, 15000],
    onRetry: (err, attempt, delayMs) => console.log(`  attempt ${attempt} failed (${err.message}); retrying in ${delayMs / 1000}s...`),
  },
);
console.log('Connected to Supabase.');
const tables = tablesResult.map((r) => r.table_name);
console.log(`Tables found: ${tables.join(', ')}`);

if (existsSync(outPath)) unlinkSync(outPath);
const sqlite = await openDb({ databasePath: outPath });
await migrate(sqlite, { databasePath: outPath });

const summary = [];
for (const table of tables) {
  // The connection can drop mid-read on this flaky route; retry the whole table read.
  // Safe: nothing is written to SQLite until the read has fully succeeded.
  const rows = await retryWithBackoff(
    () => pg.all(`SELECT * FROM ${table}`),
    {
      attempts: 40,
      delaysMs: [3000, 5000, 10000],
      onRetry: (err, attempt, delayMs) => console.log(`  [${table}] read attempt ${attempt} failed (${err.message}); retrying in ${delayMs / 1000}s...`),
    },
  );
  console.log(`  [${table}] read ${rows.length} rows`);
  let copied = 0;
  let failed = 0;
  for (const row of rows) {
    const cols = Object.keys(row);
    const placeholders = cols.map(() => '?').join(', ');
    const values = cols.map((c) => row[c]);
    try {
      await sqlite.run(
        // REPLACE, not IGNORE: migrate() pre-seeds rows (e.g. the five empty boards). The
        // Supabase row is the truth and must win, otherwise real boards/tokens are
        // silently dropped while still being counted as "copied".
        `INSERT OR REPLACE INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`,
        values,
      );
      copied += 1;
    } catch (err) {
      failed += 1;
      if (failed <= 3) console.log(`  [${table}] row skipped: ${err.message}`);
    }
  }
  summary.push({ table, source: rows.length, copied, failed });
}

console.log('\n--- Copy summary ---');
for (const s of summary) {
  console.log(`${s.table}: ${s.source} in Supabase -> ${s.copied} copied` + (s.failed ? `, ${s.failed} FAILED` : ''));
}

await pg.close();
await sqlite.close();
console.log(`\nDone. Review the counts above, then compare against Supabase before switching .env to use ${outPath}.`);
