// Messages the bot must delete later. Kept in the database so a restart does not
// leave them in users' chats.

export async function scheduleDelete(db, { board, chatId, messageId, deleteAt, now = Date.now() }) {
  await db.run(`INSERT INTO scheduled_deletes (board_no, chat_id, message_id, delete_at, created_at)
                VALUES (?, ?, ?, ?, ?)`, [board, String(chatId), Number(messageId), deleteAt, now]);
}

export async function dueDeletes(db, { now = Date.now(), limit = 100 } = {}) {
  return db.all('SELECT * FROM scheduled_deletes WHERE delete_at <= ? ORDER BY delete_at LIMIT ?', [now, limit]);
}

export async function removeScheduled(db, id) {
  await db.run('DELETE FROM scheduled_deletes WHERE id = ?', [id]);
}
