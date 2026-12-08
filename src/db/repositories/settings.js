export async function getSetting(db, key) {
  const row = await db.get('SELECT value FROM settings WHERE key = ?', [key]);
  return row ? row.value : null;
}

export async function setSetting(db, key, value) {
  await db.run(`INSERT INTO settings (key, value) VALUES (?, ?)
                ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [key, String(value)]);
}

export async function deleteSetting(db, key) {
  await db.run('DELETE FROM settings WHERE key = ?', [key]);
}
