// Second welcome media for a destination (the first lives in destinations.welcome_*).
// Stores Telegram file IDs and backup message references only, never bytes.

export async function getExtraMedia(db, destinationId) {
  const row = await db.get('SELECT * FROM welcome_media_extra WHERE destination_id = ?', [destinationId]);
  if (!row) return null;
  return {
    type: row.media_type === 'video' ? 'video' : 'photo',
    fileId: row.file_id,
    backupChatId: row.backup_chat_id ?? null,
    backupMessageId: row.backup_message_id == null ? null : Number(row.backup_message_id),
  };
}

export async function setExtraMedia(db, destinationId, { type, fileId, backupChatId = null, backupMessageId = null, now = Date.now() }) {
  await db.run(`INSERT INTO welcome_media_extra (destination_id, media_type, file_id, backup_chat_id, backup_message_id, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT (destination_id) DO UPDATE SET media_type = excluded.media_type,
                  file_id = excluded.file_id, backup_chat_id = excluded.backup_chat_id,
                  backup_message_id = excluded.backup_message_id, updated_at = excluded.updated_at`,
  [destinationId, type, fileId, backupChatId, backupMessageId, now]);
}

export async function clearExtraMedia(db, destinationId) {
  await db.run('DELETE FROM welcome_media_extra WHERE destination_id = ?', [destinationId]);
}
