// One-off: queues every existing failed/skipped join request (across every board and
// destination) for an immediate DM retry. Run this once after deploying the
// DM-retry feature, so requests from before the feature existed are not left behind.
// The retry scheduler (already running inside the bot process) then works through
// them a batch at a time — this script only marks them due, it does not send anything.
//
// Retries the whole pass on a network error (the VPS's route to Supabase is flaky).
// Safe to retry from scratch: queueExistingFailedRetries only touches rows that still
// have next_retry_at IS NULL, so re-running after a partial failure never double-queues.
import '../bootstrap.js';
import { openDb } from '../db/client.js';
import { listActive } from '../db/repositories/destinations.js';
import { queueExistingFailedRetries } from '../db/repositories/joinRequests.js';
import { retryWithBackoff } from '../db/retry.js';

const databaseUrl = (process.env.DATABASE_URL ?? '').trim() || null;
const databasePath = (process.env.DATABASE_PATH ?? '').trim() || './data/bot.sqlite';

async function run() {
  const db = await openDb({ databaseUrl, databasePath });

  let totalQueued = 0;
  for (let board = 1; board <= 5; board += 1) {
    const destinations = await listActive(db, board);
    for (const dest of destinations) {
      const queued = await queueExistingFailedRetries(db, dest.id);
      if (queued > 0) {
        console.log(`board ${board}, destination ${dest.id} (${dest.title}): queued ${queued} request(s)`);
        totalQueued += queued;
      }
    }
  }

  console.log(`\nDone. ${totalQueued} request(s) queued for an immediate retry.`);
  console.log('The running bot process will work through them a batch at a time (~25 every 10s) — no need to restart it.');
  await db.close();
}

console.log('Connecting (retrying for up to ~20 minutes if the network is flaky)...');
await retryWithBackoff(run, {
  attempts: 80,
  delaysMs: [3000, 5000, 10000, 15000],
  onRetry: (err, attempt, delayMs) => console.log(`  attempt ${attempt} failed (${err.message}); retrying in ${delayMs / 1000}s...`),
});
