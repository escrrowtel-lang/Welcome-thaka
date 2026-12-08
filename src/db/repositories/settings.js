// Settings are keyed by (key, board_no). board_no 0 means global (owner password,
// extra admins, backup channel). Board 1-5 hold per-board values such as the start message.

export const GLOBAL = 0;

export async function getSetting(db, key, board = GLOBAL) {
  const row = await db.get('SELECT value FROM settings WHERE key = ? AND board_no = ?', [key, board]);
  return row ? row.value : null;
}

export async function setSetting(db, key, value, board = GLOBAL) {
  await db.run(`INSERT INTO settings (key, board_no, value) VALUES (?, ?, ?)
                ON CONFLICT (key, board_no) DO UPDATE SET value = excluded.value`, [key, board, String(value)]);
}

export async function deleteSetting(db, key, board = GLOBAL) {
  await db.run('DELETE FROM settings WHERE key = ? AND board_no = ?', [key, board]);
}
