// Handles one update at most once per poller key. The update is marked processed
// only after the handler finishes, so a crash mid-update leads to a retry, not silent loss.

import { hasProcessedUpdate, markUpdateProcessed } from '../db/repositories/updates.js';

export async function processOnce(db, key, update, handler, now = Date.now) {
  if (await hasProcessedUpdate(db, key, update.update_id)) return { outcome: 'duplicate_update' };
  const result = await handler(update);
  await markUpdateProcessed(db, key, update.update_id, now());
  return result;
}
