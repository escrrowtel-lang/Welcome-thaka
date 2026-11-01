// Minimal structured logger. Writes one JSON object per line to stdout/stderr.
// Anything that looks like a Telegram bot token is redacted before output.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const TOKEN_PATTERN = /\b\d{5,}:[A-Za-z0-9_-]{20,}\b/g;

export function redact(value) {
  return String(value).replace(TOKEN_PATTERN, '[REDACTED_TOKEN]');
}

function sanitize(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (value instanceof Error) {
      out[key] = redact(value.message);
    } else if (typeof value === 'string') {
      out[key] = redact(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function createLogger(level = 'info', sink = null) {
  const threshold = LEVELS[level] ?? LEVELS.info;

  const write = (lvl, msg, fields) => {
    if (LEVELS[lvl] < threshold) return;
    const line = JSON.stringify({
      time: new Date().toISOString(),
      level: lvl,
      msg: redact(msg),
      ...sanitize(fields),
    });
    if (sink) sink(lvl, line);
    else if (lvl === 'error' || lvl === 'warn') process.stderr.write(line + '\n');
    else process.stdout.write(line + '\n');
  };

  return {
    debug: (msg, fields) => write('debug', msg, fields),
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
  };
}

export const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};
