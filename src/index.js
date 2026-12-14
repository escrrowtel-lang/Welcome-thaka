// Process entry point. Start with `node src/index.js` (or via systemd, see deploy/).
import './bootstrap.js';
import { loadConfig, ConfigError } from './config.js';
import { createLogger, redact } from './logger.js';
import { openDatabase, migrate, pendingMigrations } from './db/database.js';
import { markInterruptedBroadcasts } from './db/repositories/broadcasts.js';
import { getSetting, setSetting } from './db/repositories/settings.js';
import { TelegramClient } from './telegram/client.js';
import { classifyError } from './telegram/errors.js';
import { runPolling } from './bot/poller.js';
import { createApp } from './app.js';
import { createHealthServer } from './health.js';
import { createJoinRequestRetryScheduler } from './services/joinRequestRetry.js';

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
  logger.info('starting', { node: process.version, database: config.databasePath });

  const db = openDatabase(config.databasePath);
  const pending = pendingMigrations(db);
  if (pending.length > 0) logger.info('applying migrations', { count: pending.length });
  const migration = migrate(db, { databasePath: config.databasePath });
  if (migration.backupPath) logger.info('database backed up before migration', { backup: migration.backupPath });

  const interrupted = markInterruptedBroadcasts(db);
  if (interrupted > 0) logger.warn('broadcasts interrupted by a previous restart', { count: interrupted });

  const api = new TelegramClient({ token: config.botToken, baseUrl: config.telegramApiBase });
  let botInfo;
  try {
    botInfo = await api.call('getMe');
  } catch (err) {
    const c = classifyError(err);
    logger.error(`Could not reach Telegram with BOT_TOKEN (${c.reason}). Check the token and network.`);
    db.close();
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
    broadcastRunning: () => app.runner.isRunning(),
  };

  const app = createApp({
    config, db, api, logger, botInfo,
    onBotStatus: (s) => logger.warn('helper bot needs a new token', { bot: s.label, status: s.status }),
  });
  app.botManager.startAll();

  const retryScheduler = createJoinRequestRetryScheduler({
    db, logger, primaryApi: api, botManager: app.botManager,
  });
  retryScheduler.start();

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
    handle: app.handleUpdate,
    onFatal: () => logger.error('primary bot token was rejected by Telegram; check BOT_TOKEN'),
    getOffset: () => Number(getSetting(db, OFFSET_KEY) ?? 0),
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

  logger.info('polling started', { bot: botInfo.username });
  await polling;

  retryScheduler.stop();
  await app.botManager.stopAll();
  logger.info('waiting for an in-flight broadcast to finish before exit');
  if (app.runner.active) await app.runner.active;
  if (health) await new Promise((resolve) => health.close(resolve));
  db.close();
  logger.info('stopped');
}

main().catch((err) => {
  // Keep the token out of crash output.
  console.error(redact(err?.stack ?? String(err)));
  process.exit(1);
});
