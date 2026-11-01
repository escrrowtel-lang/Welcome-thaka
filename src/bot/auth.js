// Authorization for administrative actions. Compares Telegram user IDs as exact
// strings against the configured ADMIN_ID. Nothing else grants admin rights.

export function isAdminId(configuredAdminId, userId) {
  if (userId === undefined || userId === null) return false;
  return String(userId) === String(configuredAdminId);
}
