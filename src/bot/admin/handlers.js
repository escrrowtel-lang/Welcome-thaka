// Admin panel behaviour. Every entry point re-checks authorization against
// ADMIN_ID on the server, so hidden buttons or copied callback data cannot bypass it.

import { keyboards, texts } from './panel.js';
import { isAdminId } from '../auth.js';
import { isAnyAdmin } from '../../services/admins.js';
import { buildStats, buildDestinationStats } from '../../services/stats.js';
import { recentJoinRequests, countBacklog, queueExistingFailedRetries } from '../../db/repositories/joinRequests.js';
import {
  archiveDestination,
  countActive,
  createDestination,
  DuplicateDestinationError,
  getActiveById,
  listActive,
  LimitReachedError,
  updateDestination,
} from '../../db/repositories/destinations.js';
import { createBroadcastDraft, cancelDraft, getBroadcast } from '../../db/repositories/broadcasts.js';
import { countRecipients } from '../../db/repositories/users.js';
import { currentSchemaVersion } from '../../db/database.js';
import { getStartMessage, setStartMessage, resetStartMessage, renderStartMessage, DEFAULT_START_TEXT } from '../../services/startMessage.js';
import { buildTemplateVars, sendWelcomeDm } from '../../services/welcome.js';
import { storeWelcomeMedia, welcomeMediaFromMessage, clearWelcomeImage, largestPhotoFileId } from '../../services/media.js';
import {
  LIMITS,
  UserInputError,
  isSafeHttpsUrl,
  normalizeButtonLabel,
  parseChatReference,
  validateText,
} from '../../services/validation.js';
import { TelegramApiError } from '../../telegram/client.js';
import { classifyError } from '../../telegram/errors.js';

/** Parses "Label | https://..." into {label, url}, or null when invalid. */
export function parseLinkLine(line) {
  const [rawUrl = '', ...rest] = line.split('|');
  const url = rawUrl.trim();
  if (!isSafeHttpsUrl(url)) return null;
  const label = normalizeButtonLabel(rest.join('|')) ?? 'Open link';
  return { label, url };
}

export function createAdminHandlers({ db, api, logger, config, runner, adminState, botInfo, now = Date.now }) {
  const send = (chatId, text, replyMarkup) =>
    api.call('sendMessage', {
      chat_id: chatId,
      text,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });

  const showMenu = (chatId) => send(chatId, texts.mainMenu(runner.isRunning()), keyboards.mainMenu());

  async function showDestination(chatId, id) {
    const dest = getActiveById(db, id);
    if (!dest) return send(chatId, 'That destination no longer exists.', keyboards.backToMenu());
    const stats = buildDestinationStats(db, dest.id, now());
    const backlog = countBacklog(db, dest.id);
    return send(chatId, texts.destinationDetail(dest, stats, backlog), keyboards.destinationDetail(dest, backlog));
  }

  /** Validates a chat the admin sent, then creates the destination. */
  async function addChatFromMessage(adminId, chatId, msg) {
    const ref = msg.forward_from_chat
      ? { kind: 'id', value: String(msg.forward_from_chat.id) }
      : parseChatReference(msg.text);
    if (!ref) {
      return send(chatId, 'That does not look like a chat ID or @username. Try again, or send /cancel.', keyboards.cancelInput());
    }

    let chat;
    try {
      chat = await api.call('getChat', { chat_id: ref.kind === 'username' ? `@${ref.value}` : ref.value });
    } catch (err) {
      logger.warn('add destination: getChat failed', { reason: classifyError(err).reason });
      return send(chatId, 'Telegram could not find that chat. Check the ID, or make sure the bot has been added to it.', keyboards.cancelInput());
    }

    if (!['group', 'supergroup', 'channel'].includes(chat.type)) {
      return send(chatId, 'That is a private chat. Send a group or channel instead.', keyboards.cancelInput());
    }

    let member;
    try {
      member = await api.call('getChatMember', { chat_id: chat.id, user_id: botInfo.id });
    } catch {
      return send(chatId, 'The bot is not a member of that chat yet. Add it as an administrator first.', keyboards.cancelInput());
    }
    const isChatAdmin = member.status === 'administrator' || member.status === 'creator';
    const canInvite = member.status === 'creator' || member.can_invite_users === true;
    if (!isChatAdmin || !canInvite) {
      return send(chatId,
        'The bot needs to be an administrator with "Invite Users via Link" permission in that chat. Fix that, then send the chat again.',
        keyboards.cancelInput());
    }

    try {
      const dest = createDestination(db, {
        chatId: String(chat.id),
        title: String(chat.title || 'Untitled chat').slice(0, 120),
        username: chat.username ?? null,
        maxDestinations: config.maxDestinations,
        now: now(),
      });
      adminState.clear(adminId);
      logger.info('destination added', { destination_id: dest.id });
      return send(chatId, `Added ${dest.title}. It is enabled. Configure its welcome message next.`,
        keyboards.destinationDetail(dest));
    } catch (err) {
      if (err instanceof LimitReachedError || err instanceof DuplicateDestinationError) {
        adminState.clear(adminId);
        return send(chatId, err.message, keyboards.backToMenu());
      }
      throw err;
    }
  }

  async function handleInput(adminId, chatId, msg, state) {
    const text = (msg.text ?? '').trim();

    if (state.kind === 'add') {
      return addChatFromMessage(adminId, chatId, msg);
    }

    if (state.kind === 'start_msg') {
      if (text === '-') {
        resetStartMessage(db);
        adminState.clear(adminId);
        return send(chatId, 'Start message reset to the default.', keyboards.backToMenu());
      }
      const value = validateText(text, LIMITS.WELCOME_TEXT, 'Start message');
      setStartMessage(db, value);
      adminState.clear(adminId);
      logger.info('start message updated');
      await send(chatId, 'Start message saved. This is what users will see:');
      return send(chatId, renderStartMessage(db, msg.from), keyboards.backToMenu());
    }

    const dest = getActiveById(db, state.destId ?? -1);
    if (state.kind !== 'broadcast' && !dest) {
      adminState.clear(adminId);
      return showMenu(chatId);
    }

    if (state.kind === 'dest_text') {
      const value = text === '-' ? null : validateText(text, LIMITS.WELCOME_TEXT, 'Welcome text');
      updateDestination(db, dest.id, { welcome_text: value }, now());
      adminState.clear(adminId);
      await send(chatId, value ? 'Welcome text saved.' : 'Welcome text reset to the default.');
      return showDestination(chatId, dest.id);
    }

    if (state.kind === 'dest_image') {
      const media = welcomeMediaFromMessage(msg);
      if (!media) {
        return send(chatId, 'Please send a photo or a video (not a file). Send /cancel to stop.', keyboards.cancelInput());
      }
      const result = await storeWelcomeMedia({
        db, api, logger, config, destinationId: dest.id, media, now: now(),
      });
      adminState.clear(adminId);
      const kind = media.type === 'video' ? 'Welcome video' : 'Welcome image';
      await send(chatId, result.backedUp
        ? `${kind} saved and copied to the backup channel.`
        : result.error ?? `${kind} saved.`);
      return showDestination(chatId, dest.id);
    }

    if (state.kind === 'dest_link') {
      // Line 1 sets link button 1, line 2 sets link button 2. "-" clears everything.
      if (text === '-') {
        updateDestination(db, dest.id, {
          extra_url: null, button_label: null, button2_url: null, button2_label: null,
        }, now());
      } else {
        const [line1 = '', line2 = ''] = text.split('\n').map((l) => l.trim());
        const parsed1 = parseLinkLine(line1);
        if (!parsed1) {
          return send(chatId, 'Line 1 must be "Label | https://..." (or "-" to clear). Try again, or send /cancel.', keyboards.cancelInput());
        }
        const fields = { extra_url: parsed1.url, button_label: parsed1.label };
        if (line2 === '-' || line2 === '') {
          fields.button2_url = null;
          fields.button2_label = null;
        } else {
          const parsed2 = parseLinkLine(line2);
          if (!parsed2) {
            return send(chatId, 'Line 2 must be "Label | https://..." or "-" to clear. Try again, or send /cancel.', keyboards.cancelInput());
          }
          fields.button2_url = parsed2.url;
          fields.button2_label = parsed2.label;
        }
        updateDestination(db, dest.id, fields, now());
      }
      adminState.clear(adminId);
      await send(chatId, 'Link buttons saved.');
      return showDestination(chatId, dest.id);
    }

    if (state.kind === 'broadcast') {
      let draft;
      if (msg.photo) {
        const caption = String(msg.caption ?? '').trim();
        draft = createBroadcastDraft(db, {
          adminId,
          kind: 'photo',
          text: caption === '' ? null : validateText(caption, LIMITS.BROADCAST_CAPTION, 'Caption'),
          photoFileId: largestPhotoFileId(msg.photo),
          now: now(),
        });
      } else if (text !== '') {
        draft = createBroadcastDraft(db, {
          adminId,
          kind: 'text',
          text: validateText(text, LIMITS.BROADCAST_TEXT, 'Broadcast text'),
          now: now(),
        });
      } else {
        return send(chatId, 'Send text or a photo with a caption. Send /cancel to stop.', keyboards.cancelInput());
      }
      adminState.clear(adminId);
      return sendBroadcastPreview(chatId, draft);
    }

    adminState.clear(adminId);
    return showMenu(chatId);
  }

  async function sendBroadcastPreview(chatId, draft) {
    if (draft.kind === 'photo') {
      await api.call('sendPhoto', { chat_id: chatId, photo: draft.photo_file_id, caption: draft.text ?? '' });
    } else {
      await send(chatId, draft.text);
    }
    return send(chatId, texts.broadcastPreview(draft, countRecipients(db)), keyboards.broadcastPreview(draft.id));
  }

  async function handleBroadcastDecision(adminId, chatId, decision, id) {
    const draft = getBroadcast(db, id);
    if (!draft || String(draft.admin_id) !== String(adminId)) {
      return send(chatId, 'That broadcast draft was not found.', keyboards.backToMenu());
    }
    if (decision === 'no') {
      cancelDraft(db, id, now());
      return send(chatId, `Broadcast #${id} cancelled. Nothing was sent.`, keyboards.backToMenu());
    }
    if (decision === 'ok') {
      const result = runner.start(id);
      if (!result.started) {
        return send(chatId,
          result.reason === 'another_broadcast_running'
            ? 'Another broadcast is already sending.'
            : 'This broadcast was already started or cancelled.',
          keyboards.backToMenu());
      }
      logger.info('broadcast started', { broadcast_id: id, total: result.total });
      return send(chatId,
        `Broadcast #${id} started for ${result.total} reachable users. You will get a summary when it finishes.`,
        keyboards.backToMenu());
    }
    return showMenu(chatId);
  }

  async function handleDestinationAction(adminId, chatId, id, action) {
    const dest = getActiveById(db, id);
    if (!dest) return send(chatId, 'That destination no longer exists.', keyboards.backToMenu());
    if (!action) return showDestination(chatId, id);

    switch (action) {
      case 'on':
      case 'off':
        updateDestination(db, id, { enabled: action === 'on' }, now());
        logger.info('destination toggled', { destination_id: id, enabled: action === 'on' });
        return showDestination(chatId, id);
      case 'aa1': {
        updateDestination(db, id, { auto_accept_on_dm_failure: true }, now());
        // Also catch up existing requests that already failed their DM before
        // this was turned on for this destination (or before this feature
        // existed at all) — they would otherwise sit pending forever.
        const queued = queueExistingFailedRetries(db, id, { now: now() });
        logger.info('destination auto-accept-on-dm-failure turned on', { destination_id: id, backlog_queued: queued });
        if (queued > 0) {
          await send(chatId, `Also queued ${queued} existing pending request(s) for a DM retry, then auto-accept if they still can't be reached.`);
        }
        return showDestination(chatId, id);
      }
      case 'aa0':
        updateDestination(db, id, { auto_accept_on_dm_failure: false }, now());
        logger.info('destination auto-accept-on-dm-failure turned off', { destination_id: id });
        return showDestination(chatId, id);
      case 'bl': {
        if (dest.auto_accept_on_dm_failure !== 1) return showDestination(chatId, id);
        const queued = queueExistingFailedRetries(db, id, { now: now() });
        logger.info('destination backlog queued manually', { destination_id: id, backlog_queued: queued });
        await send(chatId, queued > 0
          ? `Queued ${queued} pending request(s) for a DM retry, then auto-accept if they still can't be reached.`
          : 'No pending backlog for this destination right now.');
        return showDestination(chatId, id);
      }
      case 'txt':
        adminState.set(adminId, { kind: 'dest_text', destId: id });
        return send(chatId, texts.promptText(dest), keyboards.cancelInput());
      case 'img':
        adminState.set(adminId, { kind: 'dest_image', destId: id });
        return send(chatId, texts.promptImage(dest), keyboards.cancelInput());
      case 'noimg':
        clearWelcomeImage({ db, destinationId: id, now: now() });
        return showDestination(chatId, id);
      case 'link':
        adminState.set(adminId, { kind: 'dest_link', destId: id });
        return send(chatId, texts.promptLink(dest), keyboards.cancelInput());
      case 'prev': {
        const vars = buildTemplateVars({
          user: { first_name: 'Alex', last_name: 'Example', username: 'example_user' },
          chat: { title: dest.title, username: dest.username },
        });
        // Sends the preview to the admin's own private chat.
        const result = await sendWelcomeDm({
          api, logger, dest, vars, userChatId: chatId, chatUsername: dest.username ?? null,
        });
        return send(chatId,
          result.status === 'sent' ? 'Preview sent above.' : `Preview could not be sent (${result.reason}).`,
          keyboards.destinationDetail(dest));
      }
      case 'stats':
        return send(chatId, texts.destinationStats(dest, buildDestinationStats(db, id, now())),
          keyboards.destinationDetail(dest));
      case 'rm':
        return send(chatId,
          `Remove ${dest.title}? It will stop receiving join requests and its slot frees up. Its statistics are kept.`,
          keyboards.confirmRemove(id));
      case 'rmok':
        archiveDestination(db, id, now());
        logger.info('destination archived', { destination_id: id });
        return send(chatId, `${dest.title} was removed. Its statistics are kept.`, keyboards.backToMenu());
      default:
        return showMenu(chatId);
    }
  }

  async function handleCallbackData(adminId, chatId, data) {
    const [head, ...rest] = data.split(':');

    // Checked first: "bc:ok:<id>" and "bc:no:<id>" are decisions, "bc" alone opens the prompt.
    if (head === 'bc' && rest.length === 2) {
      return handleBroadcastDecision(adminId, chatId, rest[0], Number(rest[1]));
    }
    if (head === 'd' && rest.length >= 1) {
      return handleDestinationAction(adminId, chatId, Number(rest[0]), rest[1]);
    }

    switch (head) {
      case 'menu':
      case 'cancel':
        adminState.clear(adminId);
        return showMenu(chatId);
      case 'stats':
        return send(chatId, texts.stats(buildStats(db, now())), keyboards.backToMenu());
      case 'hist':
        return send(chatId, texts.history(recentJoinRequests(db, { limit: 15 })), keyboards.backToMenu());
      case 'dests': {
        const dests = listActive(db);
        const body = dests.length
          ? `Destinations (${dests.length} of ${config.maxDestinations}). Tap one to configure it.`
          : 'No destinations yet. Use "Add destination".';
        return send(chatId, body, keyboards.destinationList(dests));
      }
      case 'add':
        if (countActive(db) >= config.maxDestinations) {
          return send(chatId, `You already have ${config.maxDestinations} destinations. Remove one first.`, keyboards.backToMenu());
        }
        adminState.set(adminId, { kind: 'add' });
        return send(chatId, texts.promptAddDestination(), keyboards.cancelInput());
      case 'bc':
        if (runner.isRunning()) {
          return send(chatId, 'A broadcast is already sending. Wait for it to finish.', keyboards.backToMenu());
        }
        adminState.set(adminId, { kind: 'broadcast' });
        return send(chatId, texts.promptBroadcast(), keyboards.cancelInput());
      case 'start':
        adminState.set(adminId, { kind: 'start_msg' });
        return send(chatId, texts.promptStart(getStartMessage(db) ?? DEFAULT_START_TEXT), keyboards.cancelInput());
      case 'help':
        return send(chatId, texts.help({
          botUsername: botInfo.username,
          activeDestinations: countActive(db),
          maxDestinations: config.maxDestinations,
          recipients: countRecipients(db),
          backupConfigured: Boolean(config.backupChannelId),
          schemaVersion: currentSchemaVersion(db),
        }), keyboards.backToMenu());
      default:
        return showMenu(chatId);
    }
  }

  /** Reports a failure to the admin without leaking internals. */
  async function reportError(chatId, err, logger) {
    if (err instanceof UserInputError) {
      return send(chatId, err.message, keyboards.cancelInput());
    }
    if (err instanceof TelegramApiError) {
      const c = classifyError(err);
      logger.warn('admin action rejected by Telegram', { reason: c.reason });
      return send(chatId, `Telegram rejected that action (${c.reason}). Nothing else was changed.`, keyboards.backToMenu());
    }
    logger.error('admin action failed', { error: err });
    return send(chatId, 'Something went wrong. Check the logs. Nothing else was changed.', keyboards.backToMenu());
  }

  return {
    showMenu,
    isAdmin: (userId) => isAnyAdmin(db, config.adminId, userId),

    /** Private message from a user who has passed the ADMIN_ID check. */
    async onMessage(msg) {
      const adminId = String(msg.from.id);
      const chatId = msg.chat.id;
      const text = (msg.text ?? '').trim();
      try {
        if (text === '/cancel') {
          adminState.clear(adminId);
          return send(chatId, 'Cancelled.', keyboards.backToMenu());
        }
        if (text === '/admin' || text === '/menu' || text === '/start') {
          adminState.clear(adminId);
          return showMenu(chatId);
        }
        const state = adminState.get(adminId);
        if (state) return await handleInput(adminId, chatId, msg, state);
        return send(chatId, 'Use /admin to open the admin panel.', keyboards.backToMenu());
      } catch (err) {
        return reportError(chatId, err, logger);
      }
    },

    /** Inline button press from a user who has passed the ADMIN_ID check. */
    async onCallback(query) {
      const adminId = String(query.from.id);
      const chatId = query.message?.chat?.id ?? query.from.id;
      await api.call('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
      try {
        return await handleCallbackData(adminId, chatId, String(query.data ?? ''));
      } catch (err) {
        return reportError(chatId, err, logger);
      }
    },
  };
}
