// Day-boundary helpers for statistics in Asia/Kolkata (UTC+05:30, no DST).
// Timestamps are stored as UTC epoch milliseconds.

export const DAY_MS = 24 * 60 * 60 * 1000;
const KOLKATA_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/** Epoch ms of local midnight (Asia/Kolkata) on the day containing `ms`. */
export function kolkataDayStart(ms) {
  const local = ms + KOLKATA_OFFSET_MS;
  return Math.floor(local / DAY_MS) * DAY_MS - KOLKATA_OFFSET_MS;
}

/**
 * Standard reporting windows as half-open [from, to) ranges in epoch ms.
 * "Last 7 days" means the current Kolkata calendar day plus the six before it.
 */
export function statsWindows(nowMs) {
  const todayStart = kolkataDayStart(nowMs);
  const LIFETIME_END = Number.MAX_SAFE_INTEGER;
  return {
    today: { from: todayStart, to: LIFETIME_END },
    yesterday: { from: todayStart - DAY_MS, to: todayStart },
    last7: { from: todayStart - 6 * DAY_MS, to: LIFETIME_END },
    lifetime: { from: 0, to: LIFETIME_END },
  };
}

const formatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: true,
});

export function formatKolkata(ms) {
  if (!Number.isFinite(ms)) return 'unknown';
  return `${formatter.format(new Date(ms))} IST`;
}
