// Admin gate, shared by the control bot and every board bot. It owns the password
// (one password for all bots), the admin list (global), and, on board bots only,
// the helper-bot screens. Everything else is delegated to the context's panel.
//
// context.board is null on the control bot, or 1-5 on a board bot.

import { getSetting, setSetting } from '../../db/repositories/settings.js';
import { hashPassword, verifyPassword } from '../../security/secrets.js';
import { listHelperBots } from '../../db/repositories/bots.js';
import { MAX_HELPER_BOTS, BotLimitError, DuplicateBotError } from '../../services/botManager.js';
import { TelegramApiError } from '../../telegram/client.js';
import { listExtraAdmins, addExtraAdmin, removeExtraAdmin, AdminError } from '../../services/admins.js';

const PWD_KEY = 'admin_password_hash';
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 128;
const GATE_STATES = ['login', 'set_password', 'change_password', 'admin_add', 'bot_token'];

const kb = {
  back: () => ({ inline_keyboard: [[{ text: '⬅️ Main menu', callback_data: 'menu' }]] }),
  bots: (bots) => ({
    inline_keyboard: [
      ...bots.map((b) => [{ text: `🗑 Remove ${b.username ? '@' + b.username : b.label}`.slice(0, 60), callback_data: `bot:rm:${b.id}` }]),
      [{ text: '➕ Add helper bot', callback_data: 'bot:add' }],
      [{ text: '🔐 Change password', callback_data: 'pwd' }, { text: '🔒 Lock panel', callback_data: 'lock' }],
      [{ text: '⬅️ Main menu', callback_data: 'menu' }],
    ],
  }),
  confirmRm: (id) => ({
    inline_keyboard: [[
      { text: 'Yes, remove', callback_data: `bot:rmok:${id}` },
      { text: 'No', callback_data: 'bots' },
    ]],
  }),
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
  const isBoard = board !== null;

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

  async function showBots(chatId) {
    if (!isBoard) return inner.showMenu(chatId);
    const bots = await listHelperBots(db, board);
    const lines = [
      `Board ${board} · helper bots (${bots.length} of ${MAX_HELPER_BOTS})`,
      '',
      'Har helper bot is board ke groups ke join requests sunta hai aur usi bot se welcome DM bhejta hai.',
      'Token database mein encrypted rehta hai, aur panel mein sirf last 4 characters dikhte hain.',
    ];
    if (!config.secretKey) lines.push('', 'Warning: BOT_SECRET_KEY set nahin hai. Naye token add nahin ho sakte.');
    if (bots.length === 0) lines.push('', 'Is board mein abhi koi helper bot nahin hai.');
    for (const b of bots) {
      const running = botManager.isHelperRunning(b.id) ? 'running' : 'stopped';
      lines.push(`• ${b.username ? '@' + b.username : b.label} (${b.token_hint ?? '—'}) · ${b.status} · ${running}`);
    }
    return send(chatId, lines.join('\n'), kb.bots(bots));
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

    if (state.kind === 'bot_token' && isBoard) {
      if (!text) return send(chatId, 'Token bhejiye, ya Cancel dabaiye.', kb.cancel());
      try {
        const added = await botManager.addBot(board, { token: text, label: 'helper' });
        adminState.clear(adminId);
        logger.info('helper bot added', { board, bot_id: added.id });
        await send(chatId, `Bot ${added.username ? '@' + added.username : ''} is board mein add ho gaya aur polling shuru ho gayi. Ye message delete kar dijiye, taaki token chat mein na rahe.`);
        return showBots(chatId);
      } catch (err) {
        if (err instanceof BotLimitError || err instanceof DuplicateBotError) {
          adminState.clear(adminId);
          return send(chatId, err.message, kb.back());
        }
        if (err instanceof TelegramApiError) {
          return send(chatId, 'Telegram ne ye token accept nahin kiya. Token dobara check kijiye (BotFather se).', kb.cancel());
        }
        if (err instanceof Error && /BOT_SECRET_KEY/.test(err.message)) {
          adminState.clear(adminId);
          return send(chatId, err.message, kb.back());
        }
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

      if (isBoard) {
        if (data === 'bots') return showBots(chatId);
        if (data === 'bot:add') {
          if (!config.secretKey) return send(chatId, 'BOT_SECRET_KEY set nahin hai. Pehle server par ye variable set kijiye.', kb.back());
          adminState.set(adminId, { kind: 'bot_token' });
          return send(chatId, 'Helper bot ka token bhejiye (BotFather se). Bot ko group mein admin banaiye, "Invite Users via Link" permission ke saath.\n\nToken ka message delete kar dijiye.', kb.cancel());
        }
        if (data.startsWith('bot:rm:')) {
          const id = Number(data.split(':')[2]);
          return send(chatId, 'Is helper bot ko remove karna hai? Uska token delete ho jayega aur polling band ho jayegi. Aap baad mein naya token add kar sakte hain.', kb.confirmRm(id));
        }
        if (data.startsWith('bot:rmok:')) {
          const id = Number(data.split(':')[2]);
          const removed = await botManager.removeHelperBot(id);
          await send(chatId, removed ? 'Helper bot remove ho gaya.' : 'Ye bot pehle hi nahin hai.');
          return showBots(chatId);
        }
      }

      if (data === 'menu' || data === 'cancel') adminState.clear(adminId);
      return inner.onCallback(query);
    },

    isAdmin: inner.isAdmin,
    hasPassword,
    showBots,
    showAdmins,
  };
}
