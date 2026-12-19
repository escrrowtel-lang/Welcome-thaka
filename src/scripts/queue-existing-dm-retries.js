// One-off: queues every existing failed/skipped join request (across every board and
// destination) for an immediate DM retry. Run this once after deploying the
// DM-retry feature, so requests from before the feature existed are not left behind.
// The retry scheduler (already running inside the bot process) then works through
// them a batch at a time — this script only marks them due, it does not send anything.
import '../bootstrap.js';
import { openDb } from '../db/client.js';
import { listActive } from '../db/repositories/destinations.js';
import { queueExistingFailedRetries } from '../db/repositories/joinRequests.js';

const databaseUrl = (process.env.DATABASE_URL ?? '').trim() || null;
const databasePath = (process.env.DATABASE_PATH ?? '').trim() || './data/bot.sqlite';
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
