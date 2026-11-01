// Short-lived "waiting for input" state per admin. Kept in memory: after a
// restart the admin simply presses the button again. Expires after 15 minutes.

const TTL_MS = 15 * 60 * 1000;

export function createAdminState(now = Date.now) {
  const map = new Map();
  return {
    set(adminId, state) {
      map.set(String(adminId), { ...state, expiresAt: now() + TTL_MS });
    },
    get(adminId) {
      const key = String(adminId);
      const entry = map.get(key);
      if (!entry) return null;
      if (entry.expiresAt < now()) {
        map.delete(key);
        return null;
      }
      return entry;
    },
    clear(adminId) {
      map.delete(String(adminId));
    },
  };
}
