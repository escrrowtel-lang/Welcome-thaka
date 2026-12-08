// Owner control panel, served by the control bot (BOT_TOKEN). It is overview and
// control only: it shows the five boards, sets or clears each board's bot token, and
// holds the global backup channel. Board data (destinations, start message,
// broadcasts, users, helper bots) is managed from each board's own bot.

import { listBoards, countHelperBots } from '../../db/repositories/bots.js';
import { getSetting } from '../../db/repositories/settings.js';
import { countActive } from '../../db/repositories/destinations.js';
import { countRecipients } from '../../db/repositories/users.js';
import { countRequests } from '../../db/repositories/joinRequests.js';
import { isAnyAdmin } from '../../services/admins.js';
import { getBackupChannel, setBackupChannel, parseBackupChannel } from '../../services/backupChannel.js';
import { BOARD_COUNT, DuplicateBotError } from '../../services/botManager.js';
import { TelegramApiError } from '../../telegram/client.js';
import { classifyError } from '../../telegram/errors.js';
import { formatKolkata } from '../../time.js';

const btn = (text, data) => ({ text, callback_data: data });
const LIFETIME = { from: 0, to: Number.MAX_SAFE_INTEGER };

const kb = {
  menu: () => ({
    inline_keyboard: [
      [btn('📋 Boards overview', 'boards')],
      [btn('🗄 Backup channel', 'backup')],
      [btn('👥 Admins (all boards)', 'admins')],
      [btn('🔐 Change password', 'pwd'), btn('🔒 Lock panel', 'lock')],
      [btn('ℹ️ Help', 'help')],
    ],
  }),
  back: () => ({ inline_keyboard: [[btn('⬅️ Main menu', 'menu')]] }),
  cancel: () => ({ inline_keyboard: [[btn('✖️ Cancel', 'cancel')]] }),
  boards: (rows) => ({
    inline_keyboard: [
      ...rows.map((r) => [btn(`Board ${r.board} · ${r.hasToken ? (r.running ? '🟢' : '🟡') : '⚪'} ${r.short}`.slice(0, 60), `board:${r.board}`)]),
      [btn('⬅️ Main menu', 'menu')],
    ],
  }),
  board: (board, hasToken) => ({
    inline_keyboard: [
      [btn(hasToken ? '🔑 Replace bot token' : '🔑 Set bot token', `board:${board}:tok`)],
      ...(hasToken ? [[btn('🗑 Clear bot token', `board:${board}:clr`)]] : []),
      [btn('⬅️ Boards', 'boards'), btn('⬅️ Main menu', 'menu')],
    ],
  }),
  confirmClear: (board) => ({
    inline_keyboard: [[btn('Yes, clear token', `board:${board}:clrok`), btn('No', `board:${board}`)]],
  }),
  backup: (hasStored) => ({
    inline_keyboard: [
      [btn('✏️ Set backup channel', 'backup:set')],
      ...(hasStored ? [[btn('🗑 Remove stored value', 'backup:clr')]] : []),
      [btn('⬅️ Main menu', 'menu')],
    ],
  }),
};

export function createControlHandlers({ db, api, logger, config, botManager, adminState, now = Date.now }) {
  const send = (chatId, text, replyMarkup) =>
    api.call('sendMessage', { chat_id: chatId, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) });

  const boardTitle = (row) => (row.username ? `@${row.username}` : (row.token_hint ? `token ${row.token_hint}` : 'no token yet'));

  async function boardSummaries() {
    const rows = await listBoards(db);
    const out = [];
    for (let board = 1; board <= BOARD_COUNT; board += 1) {
      const row = rows.find((r) => Number(r.board_no) === board) ?? { board_no: board, status: 'empty' };
      const hasToken = row.status === 'active' && Boolean(row.token_hint);
      out.push({
        board,
        hasToken,
        running: botManager.isBoardRunning(board),
        row,
        short: hasToken ? boardTitle(row) : 'no token yet',
      });
    }
    return out;
  }

  async function showMenu(chatId) {
    const lines = [
      'Owner control panel',
      '',
      'Yahan se aap paanch boards ke bot tokens set kar sakte hain, aur sabhi boards ke admins aur password manage kar sakte hain.',
      'Har board ka data (destinations, start message, broadcasts, helper bots) us board ke apne bot se manage hota hai.',
    ];
    return send(chatId, lines.join('\n'), kb.menu());
  }

  async function showBoards(chatId) {
    const rows = await boardSummaries();
    const lines = [
      'Boards overview',
      '',
      '🟢 running · 🟡 token saved but not running · ⚪ no token',
      '',
    ];
    for (const r of rows) {
      const dests = r.hasToken ? await countActive(db, r.board) : 0;
      const users = r.hasToken ? await countRecipients(db, r.board) : 0;
      lines.push(`Board ${r.board}: ${r.hasToken ? boardTitle(r.row) : 'no token'} · destinations ${dests}/${config.maxDestinations} · users ${users}`);
    }
    lines.push('', 'Board par tap karke token set ya clear kijiye.');
    return send(chatId, lines.join('\n'), kb.boards(rows));
  }

  async function showBoard(chatId, board) {
    const row = await getRow(board);
    const hasToken = row.status === 'active' && Boolean(row.token_hint);
    const dests = await countActive(db, board);
    const helpers = await countHelperBots(db, board);
    const users = await countRecipients(db, board);
    const total = (await countRequests(db, board, LIFETIME)).requests;
    const lines = [
      `Board ${board}`,
      '',
      `Bot: ${hasToken ? `${boardTitle(row)} (token ${row.token_hint})` : 'token not set'}`,
      `Status: ${hasToken ? (botManager.isBoardRunning(board) ? 'running' : 'token saved, not running (check BOT_SECRET_KEY and the logs)') : 'not set'}`,
      `Destinations: ${dests} of ${config.maxDestinations}`,
      `Helper bots: ${helpers} of 5`,
      `Reachable users: ${users}`,
      `Join requests (lifetime): ${total}`,
      '',
      'Token badalne se is board ka data nahin jaata. Sirf bot badalta hai.',
    ];
    return send(chatId, lines.join('\n'), kb.board(board, hasToken));
  }

  async function getRow(board) {
    const rows = await listBoards(db);
    return rows.find((r) => Number(r.board_no) === board) ?? { board_no: board, status: 'empty' };
  }

  async function showBackup(chatId) {
    const stored = await getSetting(db, 'backup_channel_id');
    const effective = await getBackupChannel(db, config);
    const lines = [
      'Backup channel (sabhi boards ke liye ek hi)',
      '',
      `Abhi chal raha hai: ${effective ?? 'none'}`,
      stored !== null ? `Source: panel mein set kiya gaya (${stored === '' ? 'off' : stored})` : `Source: ${config.backupChannelId ? 'BACKUP_CHANNEL_ID (environment)' : 'not set'}`,
      '',
      'Har board ka bot is channel ka admin hona chahiye, taaki welcome image copy ho sake.',
    ];
    return send(chatId, lines.join('\n'), kb.backup(stored !== null));
  }

  return {
    showMenu,

    /** Admin messages that are waiting for input on the control bot. */
    async onMessage(msg) {
      const adminId = String(msg.from.id);
      const chatId = msg.chat.id;
      const text = (msg.text ?? '').trim();
      const state = adminState.get(adminId);

      try {
        if (state?.kind === 'board_token') {
          if (!text) return send(chatId, 'Token bhejiye, ya Cancel dabaiye.', kb.cancel());
          try {
            const result = await botManager.setBoardToken(state.board, text);
            adminState.clear(adminId);
            logger.info('board token set from control panel', { board: state.board });
            await send(chatId, `Board ${state.board} ka bot ${result.username ? '@' + result.username : ''} set ho gaya aur polling shuru ho gayi. Ye message delete kar dijiye, taaki token chat mein na rahe.`);
            return showBoard(chatId, state.board);
          } catch (err) {
            if (err instanceof DuplicateBotError) return send(chatId, err.message, kb.back());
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

        if (state?.kind === 'backup_set') {
          const value = parseBackupChannel(text);
          if (value === undefined) {
            return send(chatId, 'Numeric chat ID (-100...) ya @username bhejiye. Ya /cancel dabaiye.', kb.cancel());
          }
          await setBackupChannel(db, value);
          adminState.clear(adminId);
          logger.info('backup channel set from control panel');
          await send(chatId, `Backup channel save ho gaya: ${value}`);
          return showBackup(chatId);
        }

        if (text === '/admin' || text === '/menu' || text === '/start') {
          adminState.clear(adminId);
          return showMenu(chatId);
        }
        return showMenu(chatId);
      } catch (err) {
        logger.error('control panel action failed', { error: err, reason: classifyError(err).reason });
        return send(chatId, 'Kuch galat ho gaya. Logs check kijiye. Kuch aur change nahin hua.', kb.back());
      }
    },

    /** Button presses that are not handled by the gate. */
    async onCallback(query) {
      const adminId = String(query.from.id);
      const chatId = query.message?.chat?.id ?? query.from.id;
      const data = String(query.data ?? '');
      try {
        if (data === 'menu' || data === 'cancel') {
          adminState.clear(adminId);
          return showMenu(chatId);
        }
        if (data === 'boards') return showBoards(chatId);
        if (data === 'backup') return showBackup(chatId);
        if (data === 'backup:set') {
          adminState.set(adminId, { kind: 'backup_set' });
          return send(chatId, 'Backup channel ka numeric chat ID (-100...) ya @username bhejiye.\nSabhi board bots ko is channel ka admin hona chahiye.', kb.cancel());
        }
        if (data === 'backup:clr') {
          await setBackupChannel(db, null);
          return showBackup(chatId);
        }
        if (data === 'help') {
          return send(chatId, [
            'Owner control panel · help',
            '',
            'Har board ka alag bot hota hai. Us bot ko group mein admin banaiye, "Invite Users via Link" permission ke saath.',
            'Board ke bot par /admin bhejkar us board ka panel khulta hai: destinations, start message, broadcast, stats, helper bots.',
            'Admins aur password sabhi boards par lagu hote hain.',
            `Server time (Asia/Kolkata): ${formatKolkata(now())}`,
          ].join('\n'), kb.back());
        }
        const m = /^board:(\d)(?::(tok|clr|clrok))?$/.exec(data);
        if (m) {
          const board = Number(m[1]);
          if (board < 1 || board > BOARD_COUNT) return showMenu(chatId);
          if (!m[2]) return showBoard(chatId, board);
          if (m[2] === 'tok') {
            adminState.set(adminId, { kind: 'board_token', board });
            return send(chatId, `Board ${board} ke bot ka token bhejiye (BotFather se). Token dene se pehle us bot ko group mein admin banaiye.\n\nToken ka message delete kar dijiye.`, kb.cancel());
          }
          if (m[2] === 'clr') {
            return send(chatId, `Board ${board} ka bot token clear karna hai? Bot ruk jayega. Is board ka data (destinations, users, stats) nahin jayega.`, kb.confirmClear(board));
          }
          if (m[2] === 'clrok') {
            await botManager.clearBoardToken(board);
            logger.info('board token cleared from control panel', { board });
            await send(chatId, `Board ${board} ka token clear ho gaya.`);
            return showBoard(chatId, board);
          }
        }
        return showMenu(chatId);
      } catch (err) {
        logger.error('control panel action failed', { error: err, reason: classifyError(err).reason });
        return send(chatId, 'Kuch galat ho gaya. Logs check kijiye. Kuch aur change nahin hua.', kb.back());
      }
    },

    async isAdmin(userId) {
      return isAnyAdmin(db, config.adminId, userId);
    },
  };
}
