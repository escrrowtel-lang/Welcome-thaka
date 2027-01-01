// One-off: adds every user whose welcome DM was ever delivered (dm_status = 'sent'
// in join_requests) to bot_users, for every board — i.e. reconciles everyone who
// only ever came through a join request, from before welcome.js started upserting
// them into bot_users itself on every new delivered DM. Run this once after
// deploying that fix, so historical join-request-only users become broadcast
// recipients too, not just new ones going forward.
//
// Safe to re-run: backfillFromJoinRequests only inserts rows that are still
// missing (ON CONFLICT DO NOTHING), so it never resets an existing user's
// blocked_at and never double-counts.
import '../bootstrap.js';
import { openDb } from '../db/client.js';
import { backfillFromJoinRequests, countRecipients } from '../db/repositories/users.js';
import { retryWithBackoff } from '../db/retry.js';

const databaseUrl = (process.env.DATABASE_URL ?? '').trim() || null;
const databasePath = (process.env.DATABASE_PATH ?? '').trim() || './data/bot.sqlite';

async function run() {
  const db = await openDb({ databaseUrl, databasePath });

  let totalAdded = 0;
  for (let board = 1; board <= 5; board += 1) {
    const before = await countRecipients(db, board);
    const added = await backfillFromJoinRequests(db, board);
    const after = await countRecipients(db, board);
    if (added > 0 || before > 0) {
      console.log(`board ${board}: +${added} user(s) added, reachable now ${after} (was ${before})`);
    }
    totalAdded += added;
  }

  console.log(`\nDone. ${totalAdded} user(s) added across all boards.`);
  console.log('Next broadcast on each board will reach all of them.');
  await db.close();
}

console.log('Connecting (retrying for up to ~20 minutes if the network is flaky)...');
await retryWithBackoff(run, {
  attempts: 80,
  delaysMs: [3000, 5000, 10000, 15000],
  onRetry: (err, attempt, delayMs) => console.log(`  attempt ${attempt} failed (${err.message}); retrying in ${delayMs / 1000}s...`),
});
