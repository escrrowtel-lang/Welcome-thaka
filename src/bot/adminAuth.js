// Admin password gate for the panel. Sessions and failed-attempt counters are
// kept in memory: a restart simply asks for the password again.

const SESSION_MS = 30 * 60 * 1000;
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60 * 1000;

export function createAdminAuth({ now = Date.now } = {}) {
  const sessions = new Map(); // adminId -> expiresAt
  const failures = new Map(); // adminId -> { count, lockedUntil }

  return {
    isUnlocked(adminId) {
      const key = String(adminId);
      const exp = sessions.get(key);
      if (!exp) return false;
      if (exp < now()) { sessions.delete(key); return false; }
      return true;
    },
    /** Extends the session on activity. */
    touch(adminId) {
      sessions.set(String(adminId), now() + SESSION_MS);
    },
    unlock(adminId) {
      failures.delete(String(adminId));
      sessions.set(String(adminId), now() + SESSION_MS);
    },
    lock(adminId) {
      sessions.delete(String(adminId));
    },
    /** Returns the remaining lockout in ms, or 0 when not locked. */
    lockedFor(adminId) {
      const f = failures.get(String(adminId));
      if (!f || !f.lockedUntil) return 0;
      const left = f.lockedUntil - now();
      if (left <= 0) { failures.delete(String(adminId)); return 0; }
      return left;
    },
    recordFailure(adminId) {
      const key = String(adminId);
      const f = failures.get(key) ?? { count: 0, lockedUntil: 0 };
      f.count += 1;
      if (f.count >= MAX_FAILURES) {
        f.lockedUntil = now() + LOCK_MS;
        f.count = 0;
      }
      failures.set(key, f);
      return f;
    },
  };
}
