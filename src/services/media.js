// Welcome-image storage. The database holds only Telegram file IDs and message
// references, never image bytes.
//
// If BACKUP_CHANNEL_ID is set, the image is copied into that private channel,
// and the resulting message ID is stored so the image can be re-sent later.
// If the backup fails, the image is still saved by file_id and the admin is
// told the backup did not happen.

import { updateDestination } from '../db/repositories/destinations.js';
import { setExtraMedia, clearExtraMedia } from '../db/repositories/welcomeMedia.js';
import { classifyError } from '../telegram/errors.js';

/** Returns the largest photo size's file_id from a Telegram photo array. */
export function largestPhotoFileId(photoSizes) {
  if (!Array.isArray(photoSizes) || photoSizes.length === 0) return null;
  const largest = photoSizes.reduce((best, p) => ((p.file_size ?? 0) >= (best.file_size ?? 0) ? p : best));
  return largest.file_id ?? null;
}

/**
 * Reads the welcome media from an admin's message.
 * @returns {{type: 'photo' | 'video', fileId: string} | null}
 */
export function welcomeMediaFromMessage(msg) {
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const fileId = largestPhotoFileId(msg.photo);
    return fileId ? { type: 'photo', fileId } : null;
  }
  if (msg.video?.file_id) return { type: 'video', fileId: msg.video.file_id };
  return null;
}

/**
 * Stores media in slot 1 (the destination's main welcome media) or slot 2 (the optional second one).
 * @returns {Promise<{ok: boolean, backedUp: boolean, error: string | null, destination: object}>}
 */
export async function storeWelcomeMedia({ db, api, logger, backupChannelId = null, destinationId, media, slot = 1, now = Date.now() }) {
  let backupChatId = null;
  let backupMessageId = null;
  let error = null;
  const photoFileId = media.fileId;

  if (backupChannelId) {
    try {
      const message = await api.call(media.type === 'video' ? 'sendVideo' : 'sendPhoto', {
        chat_id: backupChannelId,
        [media.type === 'video' ? 'video' : 'photo']: photoFileId,
        caption: `Welcome ${media.type} for destination #${destinationId}`,
      });
      backupChatId = String(backupChannelId);
      backupMessageId = message.message_id;
    } catch (err) {
      const c = classifyError(err);
      error = `Backup channel copy failed (${c.reason}). The image was saved without a backup.`;
      logger.warn('welcome image backup failed', { destination_id: destinationId, reason: c.reason });
    }
  }

  let destination;
  if (slot === 2) {
    await setExtraMedia(db, destinationId, {
      type: media.type, fileId: photoFileId, backupChatId, backupMessageId, now,
    });
    destination = await updateDestination(db, destinationId, {}, now);
  } else {
    destination = await updateDestination(db, destinationId, {
      welcome_media_type: media.type,
      welcome_image_file_id: photoFileId,
      welcome_image_backup_chat_id: backupChatId,
      welcome_image_backup_message_id: backupMessageId,
    }, now);
  }

  return { ok: true, backedUp: backupMessageId !== null, error, destination };
}

/** Kept for existing callers: photo-only storage. */
export function storeWelcomeImage(args) {
  return storeWelcomeMedia({ ...args, media: { type: 'photo', fileId: args.photoFileId } });
}

/** Clears a welcome media slot (1 or 2). The backup copy, if any, is left in place. */
export async function clearWelcomeImage({ db, destinationId, slot = 1, now = Date.now() }) {
  if (slot === 2) {
    await clearExtraMedia(db, destinationId);
    return updateDestination(db, destinationId, {}, now);
  }
  return updateDestination(db, destinationId, {
    welcome_media_type: 'photo',
    welcome_image_file_id: null,
    welcome_image_backup_chat_id: null,
    welcome_image_backup_message_id: null,
  }, now);
}
