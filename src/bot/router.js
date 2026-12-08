// Routes one Telegram update to the right handler. Two kinds of bot use this:
//
// Board bot (boards 1-5):
//   chat_join_request -> join-request service for this board (records, sends welcome DM)
//   private message   -> admins: board panel; other users: recorded for this board's broadcasts, /start reply
//   callback_query    -> admins: board panel; others ignored
//
// Control bot (BOT_TOKEN):
//   private message / callback_query from admins -> owner control panel
//   everyone else -> one neutral reply to /start, nothing else
//
// Join requests are never approved or declined here.

import { handleJoinRequest } from '../services/welcome.js';
import { upsertBotUser } from '../db/repositories/users.js';
import { renderStartMessage } from '../services/startMessage.js';

const NEUTRAL_START_CONTROL = 'Ye owner control bot hai. Admins ke liye hai. Welcome bot ke liye apne board ka bot use kijiye.';

async function quietAck(api, query) {
  await api.call('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
}

export function createBoardRouter({ db, api, logger, board, admin, now = Date.now }) {
  return async function route(update) {
    if (update.chat_join_request) {
      return handleJoinRequest({ db, api, logger, board, now: now() }, update.chat_join_request);
    }

    if (update.message) {
      const msg = update.message;
      if (msg.chat?.type !== 'private' || !msg.from) return { outcome: 'ignored', reason: 'not_private' };

      if (await admin.isAdmin(msg.from.id)) {
        // An administrator is not a broadcast recipient.
        await admin.onMessage(msg);
        return { outcome: 'admin_message' };
      }

      await upsertBotUser(db, board, { userId: msg.from.id, username: msg.from.username ?? null, now: now() });
      if ((msg.text ?? '').trim().startsWith('/start')) {
        const text = await renderStartMessage(db, board, msg.from);
        await api.call('sendMessage', { chat_id: msg.chat.id, text }).catch((err) => {
          logger.warn('could not reply to /start', { board, error: err });
        });
      }
      return { outcome: 'user_message' };
    }

    if (update.callback_query) {
      const query = update.callback_query;
      if (!(await admin.isAdmin(query.from?.id))) {
        await quietAck(api, query);
        return { outcome: 'ignored', reason: 'not_admin' };
      }
      await admin.onCallback(query);
      return { outcome: 'admin_callback' };
    }

    if (update.my_chat_member) {
      const change = update.my_chat_member;
      logger.info('bot membership changed', {
        board,
        chat_id: String(change.chat?.id ?? ''),
        new_status: change.new_chat_member?.status ?? 'unknown',
      });
      return { outcome: 'membership_logged' };
    }

    return { outcome: 'ignored', reason: 'unhandled_update_type' };
  };
}

export function createControlRouter({ api, logger, admin }) {
  return async function route(update) {
    if (update.message) {
      const msg = update.message;
      if (msg.chat?.type !== 'private' || !msg.from) return { outcome: 'ignored', reason: 'not_private' };
      if (await admin.isAdmin(msg.from.id)) {
        await admin.onMessage(msg);
        return { outcome: 'admin_message' };
      }
      if ((msg.text ?? '').trim().startsWith('/start')) {
        await api.call('sendMessage', { chat_id: msg.chat.id, text: NEUTRAL_START_CONTROL }).catch((err) => {
          logger.warn('could not reply on control bot', { error: err });
        });
      }
      return { outcome: 'control_non_admin' };
    }

    if (update.callback_query) {
      const query = update.callback_query;
      if (!(await admin.isAdmin(query.from?.id))) {
        await quietAck(api, query);
        return { outcome: 'ignored', reason: 'not_admin' };
      }
      await admin.onCallback(query);
      return { outcome: 'admin_callback' };
    }

    return { outcome: 'ignored', reason: 'unhandled_update_type' };
  };
}

