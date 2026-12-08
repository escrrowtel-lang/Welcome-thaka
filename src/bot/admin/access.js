// Admin gate, shared by the control bot and every board bot. It owns the password
// (one password for all bots) and the admin list (global). Everything else is
// delegated to the context's panel.
//
// context.board is null on the control bot, or 1-5 on a board bot.

import { getSetting, setSetting } from '../../db/repositories/settings.js';
import { hashPassword, verifyPassword } from '../../security/secrets.js';
import { listExtraAdmins, addExtraAdmin, removeExtraAdmin, AdminError } from '../../services/admins.js';

const PWD_KEY = 'admin_password_hash';
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 128;
const GATE_STATES = ['login', 'set_password', 'change_password', 'admin_add'];

const kb = {
  back: () => ({ inline_keyboard: [[{ text: '⬅️ Main menu', callback_data: 'menu' }]] }),
  cancel: () => ({ inline_keyboard: [[{ text: '✖️ Cancel', callback_data: 'cancel' }]] }),
  admins: (ids) => ({
    inline_keyboard: [
      ...ids.map((id) => [{ text: `🗑 Remove ${id}`, callback_data: `adm:rm:${id}` }]),
      [{ text: '➕ Add admin', callback_data: 'adm:add' }],
      [{ text: '⬅️ Main menu', callback_data: 'menu' }],
    ],
  }),
};

export function createAdminGate({ db, api, logger, config, auth, adminState, botManager = null, inner, board = null, now = Date.now }) {
  const send = (chatId, text, replyMarkup) =>
    api.call('sendMessage', { chat_id: chatId, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) });

  const hasPassword = async () => Boolean(await getSetting(db, PWD_KEY));

  function lockMessage(adminId) {
    const left = auth.lockedFor(adminId);
    return left > 0
      ? `Too many wrong attempts. Try again in ${Math.ceil(left / 60000)} minute(s).`
      : null;
  }

  async function promptLogin(chatId, adminId) {
    if (!(await hasPassword())) {
      adminState.set(adminId, { kind: 'set_password' });
      return send(chatId,
        `Admin password abhi set nahin hai. Ek naya password bhejiye (kam se kam ${MIN_PASSWORD} characters).\n\nSecurity: password ka message chat mein reh jata hai. Set hone ke baad us message ko Telegram se delete kar dijiye.`,
        kb.cancel());
    }
    adminState.set(adminId, { kind: 'login' });
    return send(chatId, 'Admin panel locked hai. Admin password bhejiye.\n\nPassword ka message delete kar dijiye, taaki chat mein na rahe.', kb.cancel());
  }

  async function unlockedMenu(adminId, chatId) {
    auth.unlock(adminId);
    return inner.showMenu(chatId);
  }

  async function showAdmins(chatId) {
    const ids = await listExtraAdmins(db);
    const lines = [
      'Admins (sab boards par lagu)',
      '',
      `Owner (ADMIN_ID): ${config.adminId}`,
      ids.length ? 'Extra admins:' : 'Abhi koi extra admin nahin hai.',
      ...ids.map((id) => `• ${id}`),
      '',
      'Extra admin ko sab boards par poora panel access milta hai, aur wo bhi naye admin add ya remove kar sakta hai. Owner (ADMIN_ID) ko koi remove nahin kar sakta.',
    ];
    return send(chatId, lines.join('\n'), kb.admins(ids));
  }

  async function handleInput(adminId, chatId, msg, state) {
    const text = (msg.text ?? '').trim();

    if (state.kind === 'login' || state.kind === 'set_password' || state.kind === 'change_password') {
      if (state.kind === 'login') {
        const wait = lockMessage(adminId);
        if (wait) return send(chatId, wait, kb.cancel());
        if (text.length > MAX_PASSWORD) return send(chatId, 'Wrong password.', kb.cancel());
        const ok = await verifyPassword(text, await getSetting(db, PWD_KEY));
        if (!ok) {
          auth.recordFailure(adminId);
          logger.warn('admin password rejected');
          return send(chatId, lockMessage(adminId) ?? 'Wrong password. Dobara try kijiye.', kb.cancel());
        }
        adminState.clear(adminId);
        await send(chatId, 'Unlocked.');
        return unlockedMenu(adminId, chatId);
      }

      if (text.length < MIN_PASSWORD || text.length > MAX_PASSWORD) {
        return send(chatId, `Password ${MIN_PASSWORD} se ${MAX_PASSWORD} characters ke beech hona chahiye.`, kb.cancel());
      }
      await setSetting(db, PWD_KEY, await hashPassword(text));
      adminState.clear(adminId);
      logger.info('admin password set');
      await send(chatId, 'Password save ho gaya. Ye message Telegram se delete kar dijiye.');
      return unlockedMenu(adminId, chatId);
    }

    if (state.kind === 'admin_add') {
      try {
        const id = await addExtraAdmin(db, { ownerId: config.adminId, userId: text });
        adminState.clear(adminId);
        logger.info('admin added', { by: 'owner' });
        await send(chatId, `Admin add ho gaya (ID ${id}). Unhe panel use karne ke liye pehle is bot ko ek baar /start karna hoga, aur panel ka password unhe bhi chahiye hoga.`);
        return showAdmins(chatId);
      } catch (err) {
        if (err instanceof AdminError) return send(chatId, err.message, kb.cancel());
        throw err;
      }
    }

    return null;
  }

  return {
    async onMessage(msg) {
      const adminId = String(msg.from.id);
      const chatId = msg.chat.id;
      const text = (msg.text ?? '').trim();
      if (text === '/cancel') {
        adminState.clear(adminId);
        return send(chatId, 'Cancelled.', kb.back());
      }

      if (!auth.isUnlocked(adminId)) {
        const state = adminState.get(adminId);
        if (state && ['login', 'set_password', 'change_password'].includes(state.kind)) {
          return handleInput(adminId, chatId, msg, state);
        }
        return promptLogin(chatId, adminId);
      }

      auth.touch(adminId);
      const state = adminState.get(adminId);
      if (state && GATE_STATES.includes(state.kind)) return handleInput(adminId, chatId, msg, state);
      return inner.onMessage(msg);
    },

    async onCallback(query) {
      const adminId = String(query.from.id);
      const chatId = query.message?.chat?.id ?? query.from.id;
      const data = String(query.data ?? '');
      await api.call('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
      if (!auth.isUnlocked(adminId)) return promptLogin(chatId, adminId);
      auth.touch(adminId);

      if (data === 'lock') {
        auth.lock(adminId);
        adminState.clear(adminId);
        return send(chatId, 'Panel locked. /admin se dobara password dalna hoga.');
      }
      if (data === 'pwd') {
        adminState.set(adminId, { kind: 'change_password' });
        return send(chatId, `Naya admin password bhejiye (${MIN_PASSWORD}+ characters). Ye password sabhi bots par chalega.`, kb.cancel());
      }
      if (data === 'admins') return showAdmins(chatId);
      if (data === 'adm:add') {
        adminState.set(adminId, { kind: 'admin_add' });
        return send(chatId, 'Naye admin ka numeric Telegram user ID bhejiye.\n(Ye ID @userinfobot se milti hai.)', kb.cancel());
      }
      if (data.startsWith('adm:rm:')) {
        const id = data.slice('adm:rm:'.length);
        const removed = await removeExtraAdmin(db, id);
        logger.info('admin removed', { removed });
        await send(chatId, removed ? `Admin ${id} remove ho gaya.` : 'Ye admin pehle se nahin hai.');
        return showAdmins(chatId);
      }

      if (data === 'menu' || data === 'cancel') adminState.clear(adminId);
      return inner.onCallback(query);
    },

    isAdmin: inner.isAdmin,
    hasPassword,
    showAdmins,
  };
}
