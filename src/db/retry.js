// Retries an async operation with backoff. Used for the first database query at
// startup, so a brief network blip reaching Supabase does not kill the whole
// process on the very first attempt.
//
// This never retries forever and never changes which database is used: after
// `attempts` tries it throws the last error, so a real, sustained outage still
// fails startup clearly (see src/index.js, which then exits non-zero).

/**
 * @param {() => Promise<T>} fn
 * @param {{ attempts?: number, delaysMs?: number[], onRetry?: (err: Error, attempt: number, delayMs: number) => void, sleep?: (ms: number) => Promise<void> }} [opts]
 * @returns {Promise<T>}
 */
export async function retryWithBackoff(fn, {
  attempts = 3,
  delaysMs = [2000, 5000, 10000],
  onRetry = () => {},
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (attempts < 1) throw new Error('attempts must be at least 1');
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) {
        const delayMs = delaysMs[Math.min(i, delaysMs.length - 1)];
        onRetry(err, i + 1, delayMs);
        await sleep(delayMs);
      }
    }
  }
  throw lastErr;
}
