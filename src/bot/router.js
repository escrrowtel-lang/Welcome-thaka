// Routes one Telegram update to the right handler.
//   chat_join_request  -> join-request service (records request, sends welcome DM)
//   private message    -> records the user for broadcasts; admin panel for admins
//   callback_query     -> admin panel for admins; other users are ignored
// Join requests are never approved or declined here.

import { handleJoinRequest } from '../services/welcome.js';
import { upsertBotUser } from '../db/repositories/users.js';

const NON_ADMIN_WELCOME = [
  'Hello. This bot sends a welcome message when you request to join a group or channel it manages.',
  'It does not approve or decline requests. Administrators handle those in Telegram.',
].join('\n');

export function createRouter({ db, api, logger, admin, now = Date.now }) {
  return async function route(update) {
    if (update.chat_join_request) {
      return handleJoinRequest({ db, api, logger, now: now() }, update.chat_join_request);
    }

    if (update.message) {
      const msg = update.message;
      if (msg.chat?.type !== 'private' || !msg.from) return { outcome: 'ignored', reason: 'not_private' };

      if (admin.isAdmin(msg.from.id)) {
        // The administrator is not a broadcast recipient.
        await admin.onMessage(msg);
        return { outcome: 'admin_message' };
      }

      upsertBotUser(db, { userId: msg.from.id, username: msg.from.username ?? null, now: now() });
      if ((msg.text ?? '').trim().startsWith('/start')) {
        await api.call('sendMessage', { chat_id: msg.chat.id, text: NON_ADMIN_WELCOME }).catch((err) => {
          logger.warn('could not reply to /start', { error: err });
        });
      }
      return { outcome: 'user_message' };
    }

    if (update.callback_query) {
      const query = update.callback_query;
      if (!admin.isAdmin(query.from?.id)) {
        // Acknowledge quietly so the button stops spinning; do nothing else.
        await api.call('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
        return { outcome: 'ignored', reason: 'not_admin' };
      }
      await admin.onCallback(query);
      return { outcome: 'admin_callback' };
    }

    if (update.my_chat_member) {
      const change = update.my_chat_member;
      logger.info('bot membership changed', {
        chat_id: String(change.chat?.id ?? ''),
        new_status: change.new_chat_member?.status ?? 'unknown',
      });
      return { outcome: 'membership_logged' };
    }

    return { outcome: 'ignored', reason: 'unhandled_update_type' };
  };
}
