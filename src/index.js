// Process entry point. Start with `node src/index.js` (or via systemd, see deploy/).
import './bootstrap.js';
import { loadConfig, ConfigError } from './config.js';
import { createLogger, redact } from './logger.js';
import { openDb } from './db/client.js';
import { migrate, pendingMigrations } from './db/database.js';
import { retryWithBackoff } from './db/retry.js';
import { markInterruptedBroadcasts } from './db/repositories/broadcasts.js';
import { getSetting, setSetting } from './db/repositories/settings.js';
import { TelegramClient } from './telegram/client.js';
import { classifyError } from './telegram/errors.js';
import { runPolling } from './bot/poller.js';
import { createApp } from './app.js';
import { createHealthServer } from './health.js';
import { createJoinRequestRetryScheduler } from './services/joinRequestRetryScheduler.js';
import { createScheduledDeleteScheduler } from './services/scheduledDeleteScheduler.js';

const OFFSET_KEY = 'telegram_update_offset';

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      console.error('\nSee .env.example and README.md for the required settings.');
      process.exit(1);
    }
    throw err;
  }

  const logger = createLogger(config.logLevel);
  logger.info('starting', {
    node: process.version,
    database: config.databaseUrl ? 'postgres (Supabase)' : config.databasePath,
  });

  const db = await openDb({ databaseUrl: config.databaseUrl, databasePath: config.databasePath, logger });

  // The first real query is the one that proves the database is actually reachable.
  // For Postgres (Supabase) only: a brief network blip while the pooler recovers
  // should not kill the whole process on the very first attempt. This still fails
  // startup clearly — never silently, never by falling back to SQLite — once every
  // attempt is exhausted; see retryWithBackoff.
  const checkDbReachable = () => pendingMigrations(db);
  const pending = config.databaseUrl
    ? await retryWithBackoff(checkDbReachable, {
      // This VPS's route to Supabase has repeated multi-minute blips (see the
      // network incident this was hardened for). 3 quick attempts (~17s total)
      // kept losing that race on restart, crash-looping the process. Longer
      // window (~5 min) rides out a typical blip without masking a real outage.
      attempts: 12,
      delaysMs: [2000, 5000, 10000, 15000, 30000],
      onRetry: (err, attempt, delayMs) => logger.warn('database not reachable yet, retrying', {
        attempt, delayMs, error: err.message,
      }),
    }).catch((err) => {
      logger.error('database is still unreachable after retrying; not starting', { error: err.message });
      throw err;
    })
    : await checkDbReachable();
  if (pending.length > 0) logger.info('applying migrations', { count: pending.length });
  const migration = await migrate(db, { databasePath: config.databasePath });
  if (migration.backupPath) logger.info('database backed up before migration', { backup: migration.backupPath });

  const interrupted = await markInterruptedBroadcasts(db);
  if (interrupted > 0) logger.warn('broadcasts interrupted by a previous restart', { count: interrupted });

  const api = new TelegramClient({ token: config.botToken, baseUrl: config.telegramApiBase });
  let botInfo;
  try {
    botInfo = await api.call('getMe');
  } catch (err) {
    const c = classifyError(err);
    logger.error(`Could not reach Telegram with BOT_TOKEN (${c.reason}). Check the token and network.`);
    await db.close();
    process.exit(1);
  }
  logger.info('bot identity verified', { username: botInfo.username });

  // Long polling requires no webhook to be set. Pending updates are kept.
  await api.call('deleteWebhook', { drop_pending_updates: false }).catch((err) => {
    logger.warn('deleteWebhook failed; continuing', { reason: classifyError(err).reason });
  });

  const state = {
    polling: 'starting',
    lastPollOkAt: null,
    lastPollError: null,
    broadcastRunning: () => app.anyBroadcastRunning(),
  };

  const app = createApp({
    config, db, api, logger, botInfo,
    onBotStatus: (s) => logger.warn('bot needs a new token', { kind: s.kind, board: s.board, status: s.status }),
  });
  await app.botManager.startAll();

  const retryScheduler = createJoinRequestRetryScheduler({ db, logger, botManager: app.botManager });
  retryScheduler.start();
  const deleteScheduler = createScheduledDeleteScheduler({ db, logger, botManager: app.botManager });
  deleteScheduler.start();

  const health = config.healthPort > 0
    ? createHealthServer({ host: config.healthHost, port: config.healthPort, state, db })
    : null;
  if (health) {
    health.on('error', (err) => logger.error('health endpoint failed', { error: err }));
    logger.info('health endpoint listening', { host: config.healthHost, port: config.healthPort });
  }

  const controller = new AbortController();
  const stop = (signal) => {
    logger.info('shutdown requested', { signal });
    controller.abort();
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));

  const polling = runPolling({
    api,
    handle: app.handleControlUpdate,
    onFatal: () => logger.error('control bot token was rejected by Telegram; check BOT_TOKEN'),
    getOffset: async () => Number((await getSetting(db, OFFSET_KEY)) ?? 0),
    setOffset: (offset) => setSetting(db, OFFSET_KEY, offset),
    logger,
    signal: controller.signal,
    onPoll: (result) => {
      if (result.ok) {
        state.polling = 'ok';
        state.lastPollOkAt = Date.now();
        state.lastPollError = null;
      } else {
        state.polling = 'error';
        state.lastPollError = result.reason;
      }
    },
  });

  logger.info('control polling started', { bot: botInfo.username });
  await polling;

  retryScheduler.stop();
  deleteScheduler.stop();
  await app.botManager.stopAll();
  logger.info('waiting for an in-flight broadcast to finish before exit');
  await app.waitForBroadcasts();
  if (health) await new Promise((resolve) => health.close(resolve));
  await db.close();
  logger.info('stopped');
}

main().catch((err) => {
  // Keep the token out of crash output.
  console.error(redact(err?.stack ?? String(err)));
  process.exit(1);
});
