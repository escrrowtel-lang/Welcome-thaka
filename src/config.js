// Configuration loader. Reads environment variables, validates them, and returns
// a frozen object. Secrets are never logged; see logger.js for redaction.

export const MAX_DESTINATIONS = 5;

export class ConfigError extends Error {
  constructor(problems) {
    super(`Invalid configuration:\n - ${problems.join('\n - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

function int(env, name, fallback, { min, max }, problems) {
  const raw = (env[name] ?? '').toString().trim();
  if (raw === '') return fallback;
  if (!/^\d+$/.test(raw)) {
    problems.push(`${name} must be a whole number`);
    return fallback;
  }
  const value = Number(raw);
  if (value < min || value > max) {
    problems.push(`${name} must be between ${min} and ${max}`);
    return fallback;
  }
  return value;
}

/**
 * @param {Record<string, string | undefined>} env
 */
export function loadConfig(env = process.env) {
  const problems = [];

  const botToken = (env.BOT_TOKEN ?? '').trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(botToken)) {
    problems.push('BOT_TOKEN is missing or malformed (copy it from @BotFather)');
  }

  const adminId = (env.ADMIN_ID ?? '').trim();
  if (!/^\d{1,15}$/.test(adminId) || Number(adminId) <= 0) {
    problems.push('ADMIN_ID is missing or not a numeric Telegram user ID');
  }

  const backupRaw = (env.BACKUP_CHANNEL_ID ?? '').trim();
  let backupChannelId = null;
  if (backupRaw !== '') {
    if (/^-?\d+$/.test(backupRaw) || /^@[A-Za-z][A-Za-z0-9_]{4,}$/.test(backupRaw)) {
      backupChannelId = backupRaw;
    } else {
      problems.push('BACKUP_CHANNEL_ID must be a numeric chat ID (e.g. -1001234567890) or @username');
    }
  }

  const databasePath = (env.DATABASE_PATH ?? '').trim() || './data/bot.sqlite';

  // Production: Supabase Postgres connection string. When set, it is used instead of SQLite.
  const databaseUrl = (env.DATABASE_URL ?? '').trim() || null;
  if (databaseUrl && !/^postgres(ql)?:\/\/[^\s]+$/.test(databaseUrl)) {
    problems.push('DATABASE_URL must start with postgresql:// (copy it from Supabase, Connect screen)');
  }

  const healthPort = int(env, 'HEALTH_PORT', 8787, { min: 0, max: 65535 }, problems);
  const broadcastPerSecond = int(env, 'BROADCAST_PER_SECOND', 20, { min: 1, max: 30 }, problems);

  // Only for pointing the bot at a local mock Telegram server in tests.
  // Production leaves this unset so requests go to api.telegram.org.
  const telegramApiBase = (env.TELEGRAM_API_BASE ?? '').trim() || 'https://api.telegram.org';
  if (!/^https?:\/\/[^\s]+$/.test(telegramApiBase)) {
    problems.push('TELEGRAM_API_BASE must be an http(s) URL');
  }

  // Needed only to store helper-bot tokens from the admin panel. Must be long and random.
  const secretRaw = (env.BOT_SECRET_KEY ?? '').trim();
  let secretKey = null;
  if (secretRaw !== '') {
    if (secretRaw.length < 32) problems.push('BOT_SECRET_KEY must be at least 32 characters');
    else secretKey = secretRaw;
  }

  const logLevel = (env.LOG_LEVEL ?? 'info').trim().toLowerCase();
  if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) {
    problems.push('LOG_LEVEL must be one of: debug, info, warn, error');
  }

  if (problems.length > 0) throw new ConfigError(problems);

  return Object.freeze({
    botToken,
    secretKey,
    telegramApiBase: telegramApiBase.replace(/\/+$/, ''),
    adminId,
    backupChannelId,
    databasePath,
    databaseUrl,
    healthPort,
    healthHost: '127.0.0.1',
    broadcastPerSecond,
    logLevel,
    maxDestinations: MAX_DESTINATIONS,
    // Statistics are displayed in this fixed-offset zone (India has no DST).
    statsTimeZone: 'Asia/Kolkata',
  });
}
