// Admin panel behaviour. Every entry point re-checks authorization against
// ADMIN_ID on the server, so hidden buttons or copied callback data cannot bypass it.

import { keyboards, texts } from './panel.js';
import { isAdminId } from '../auth.js';
import { isAnyAdmin } from '../../services/admins.js';
import { buildStats, buildDestinationStats } from '../../services/stats.js';
import {
  recentJoinRequests, countBacklog, queueExistingFailedRetries,
  countStuckApprovals, queueStuckApprovals,
} from '../../db/repositories/joinRequests.js';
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
import { getBackupChannel } from '../../services/backupChannel.js';
import { countRecipients } from '../../db/repositories/users.js';
import { currentSchemaVersion } from '../../db/database.js';
import { getStartMessage, setStartMessage, resetStartMessage, renderStartMessage, DEFAULT_START_TEXT } from '../../services/startMessage.js';
import { buildTemplateVars, sendWelcomeDm } from '../../services/welcome.js';
import { storeWelcomeMedia, welcomeMediaFromMessage, clearWelcomeImage, largestPhotoFileId } from '../../services/media.js';
import { getExtraMedia } from '../../db/repositories/welcomeMedia.js';
import { isAutoAcceptOn, setAutoAccept } from '../../services/autoAccept.js';
import { isMediaProtectOn, setMediaProtect, welcomeMediaOptions } from '../../services/mediaProtect.js';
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

/**
 * Board panel: everything an admin does on one board's bot. `board` is 1-5.
 * Every query is scoped to this board, so one board never sees another's data.
 */
export function createAdminHandlers({ db, board, api, logger, config, runner, adminState, botInfo, now = Date.now }) {
  const send = (chatId, text, replyMarkup) =>
    api.call('sendMessage', {
      chat_id: chatId,
      text,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });

  const showMenu = async (chatId) => send(chatId, texts.mainMenu(board, runner.isRunning()),
    keyboards.mainMenu(await isAutoAcceptOn(db, board), await isMediaProtectOn(db, board)));

  async function showDestination(chatId, id) {
    const dest = await getActiveById(db, board, id);
    if (!dest) return send(chatId, 'That destination no longer exists.', keyboards.backToMenu());
    const stats = await buildDestinationStats(db, board, dest.id, now());
    dest.extra_media = await getExtraMedia(db, dest.id);
    return send(chatId, texts.destinationDetail(dest, stats), keyboards.destinationDetail(dest));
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
      const dest = await createDestination(db, board, {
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
        await resetStartMessage(db, board);
        adminState.clear(adminId);
        return send(chatId, 'Start message reset to the default.', keyboards.backToMenu());
      }
      const value = validateText(text, LIMITS.WELCOME_TEXT, 'Start message');
      await setStartMessage(db, board, value);
      adminState.clear(adminId);
      logger.info('start message updated');
      await send(chatId, 'Start message saved. This is what users will see:');
      return send(chatId, await renderStartMessage(db, board, msg.from), keyboards.backToMenu());
    }

    const dest = await getActiveById(db, board, state.destId ?? -1);
    if (state.kind !== 'broadcast' && !dest) {
      adminState.clear(adminId);
      return showMenu(chatId);
    }

    if (state.kind === 'dest_text') {
      const value = text === '-' ? null : validateText(text, LIMITS.WELCOME_TEXT, 'Welcome text');
      await updateDestination(db, dest.id, { welcome_text: value }, now());
      adminState.clear(adminId);
      await send(chatId, value ? 'Welcome text saved.' : 'Welcome text reset to the default.');
      return showDestination(chatId, dest.id);
    }

    if (state.kind === 'dest_image') {
      const media = welcomeMediaFromMessage(msg);
      if (!media) {
        return send(chatId, 'Please send a photo or a video (not a file). Send /cancel to stop.', keyboards.cancelInput());
      }
      const slot = state.slot === 2 ? 2 : 1;
      const result = await storeWelcomeMedia({
        db, api, logger, destinationId: dest.id, media, slot, now: now(),
        backupChannelId: await getBackupChannel(db, config),
      });
      adminState.clear(adminId);
      const kind = `${media.type === 'video' ? 'Welcome video' : 'Welcome image'} ${slot === 2 ? '(2nd)' : '(1st)'}`;
      await send(chatId, result.backedUp
        ? `${kind} saved and copied to the backup channel.`
        : result.error ?? `${kind} saved.`);
      return showDestination(chatId, dest.id);
    }

    if (state.kind === 'btn_link') {
      const target = await getActiveById(db, board, state.destId ?? -1);
      if (!target) { adminState.clear(adminId); return send(chatId, 'That destination no longer exists.', keyboards.backToMenu()); }
      const slot = state.slot;
      if (text === '-') {
        const fields = slot === 1 ? { extra_url: null, button_label: null } : { button2_url: null, button2_label: null };
        await updateDestination(db, target.id, fields, now());
        adminState.clear(adminId);
        return send(chatId, texts.buttonsMenu(await getActiveById(db, board, target.id)), keyboards.buttonsMenu(await getActiveById(db, board, target.id)));
      }
      if (!isSafeHttpsUrl(text)) {
        return send(chatId, 'Ye https link nahin hai. https:// se shuru hone wala link bhejiye, ya "-" bhejiye remove karne ke liye.', keyboards.cancelInput());
      }
      adminState.set(adminId, { kind: 'btn_name', destId: target.id, slot, url: text });
      return send(chatId, texts.promptButtonName(slot), keyboards.cancelInput());
    }

    if (state.kind === 'btn_name') {
      const target = await getActiveById(db, board, state.destId ?? -1);
      if (!target) { adminState.clear(adminId); return send(chatId, 'That destination no longer exists.', keyboards.backToMenu()); }
      const label = normalizeButtonLabel(text);
      if (!label) return send(chatId, 'Naam khali nahin ho sakta. Naam bhejiye, ya /cancel dabaiye.', keyboards.cancelInput());
      const fields = state.slot === 1
        ? { extra_url: state.url, button_label: label }
        : { button2_url: state.url, button2_label: label };
      await updateDestination(db, target.id, fields, now());
      adminState.clear(adminId);
      await send(chatId, `Button ${state.slot} save ho gaya.`);
      return send(chatId, texts.buttonsMenu(await getActiveById(db, board, target.id)), keyboards.buttonsMenu(await getActiveById(db, board, target.id)));
    }

    if (state.kind === 'btn_share_link') {
      const target = await getActiveById(db, board, state.destId ?? -1);
      if (!target) { adminState.clear(adminId); return send(chatId, 'That destination no longer exists.', keyboards.backToMenu()); }
      if (text === '-') {
        await updateDestination(db, target.id, { share_url: null, share_label: null }, now());
        adminState.clear(adminId);
        return send(chatId, texts.buttonsMenu(await getActiveById(db, board, target.id)), keyboards.buttonsMenu(await getActiveById(db, board, target.id)));
      }
      if (!isSafeHttpsUrl(text)) {
        return send(chatId, 'Ye https link nahin hai. https:// se shuru hone wala link bhejiye, ya "-" bhejiye link hatane ke liye.', keyboards.cancelInput());
      }
      adminState.set(adminId, { kind: 'btn_share_name', destId: target.id, url: text });
      return send(chatId, texts.promptShareLinkName(), keyboards.cancelInput());
    }

    if (state.kind === 'btn_share_name') {
      const target = await getActiveById(db, board, state.destId ?? -1);
      if (!target) { adminState.clear(adminId); return send(chatId, 'That destination no longer exists.', keyboards.backToMenu()); }
      const label = normalizeButtonLabel(text);
      if (!label) return send(chatId, 'Naam khali nahin ho sakta. Naam bhejiye, ya /cancel dabaiye.', keyboards.cancelInput());
      await updateDestination(db, target.id, { share_url: state.url, share_label: label }, now());
      adminState.clear(adminId);
      await send(chatId, 'Button 3 ka link save ho gaya.');
      return send(chatId, texts.buttonsMenu(await getActiveById(db, board, target.id)), keyboards.buttonsMenu(await getActiveById(db, board, target.id)));
    }

    if (state.kind === 'btn_share') {
      const target = await getActiveById(db, board, state.destId ?? -1);
      if (!target) { adminState.clear(adminId); return send(chatId, 'That destination no longer exists.', keyboards.backToMenu()); }
      const label = text === '-' ? null : normalizeButtonLabel(text);
      if (text !== '-' && !label) return send(chatId, 'Naam khali nahin ho sakta. Naam bhejiye, "-" default ke liye, ya /cancel.', keyboards.cancelInput());
      await updateDestination(db, target.id, { share_label: label }, now());
      adminState.clear(adminId);
      await send(chatId, 'Share button ka naam save ho gaya.');
      return send(chatId, texts.buttonsMenu(await getActiveById(db, board, target.id)), keyboards.buttonsMenu(await getActiveById(db, board, target.id)));
    }

    if (state.kind === 'broadcast') {
      let draft;
      if (msg.photo) {
        const caption = String(msg.caption ?? '').trim();
        draft = await createBroadcastDraft(db, board, {
          adminId,
          kind: 'photo',
          text: caption === '' ? null : validateText(caption, LIMITS.BROADCAST_CAPTION, 'Caption'),
          photoFileId: largestPhotoFileId(msg.photo),
          now: now(),
        });
      } else if (text !== '') {
        draft = await createBroadcastDraft(db, board, {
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
    return send(chatId, texts.broadcastPreview(draft, await countRecipients(db, board)), keyboards.broadcastPreview(draft.id));
  }

  async function handleBroadcastDecision(adminId, chatId, decision, id) {
    const draft = await getBroadcast(db, id);
    if (!draft || Number(draft.board_no) !== board || String(draft.admin_id) !== String(adminId)) {
      return send(chatId, 'That broadcast draft was not found.', keyboards.backToMenu());
    }
    if (decision === 'no') {
      await cancelDraft(db, id, now());
      return send(chatId, `Broadcast #${id} cancelled. Nothing was sent.`, keyboards.backToMenu());
    }
    if (decision === 'ok') {
      // Reserved before runner.start() so onProgress has somewhere to report to even if a
      // batch finishes before the initial message below comes back with its message_id.
      const progress = { messageId: null, queued: [] };
      const renderProgress = ({ sent, failed, total, status }) => {
        const attempted = sent + failed;
        const pct = attempted > 0 ? Math.round((sent / attempted) * 100) : 0;
        if (status === 'completed') return `Broadcast #${id} finished: ${sent}/${attempted} delivered (${pct}%) of ${total} reachable, ${failed} failed.`;
        if (status === 'interrupted') return `Broadcast #${id} stopped early (interrupted): ${sent}/${attempted} delivered (${pct}%) of ${total} reachable so far, ${failed} failed.`;
        return `Broadcast #${id} sending: ${sent}/${total} delivered (${pct}%), ${failed} failed so far.`;
      };
      const onProgress = async (update) => {
        if (progress.messageId == null) {
          // The initial message hasn't come back yet; the next tick will show up-to-date numbers anyway.
          progress.queued.push(update);
          return;
        }
        await api.call('editMessageText', {
          chat_id: chatId, message_id: progress.messageId, text: renderProgress(update),
        });
      };

      const result = await runner.start(id, { onProgress });
      if (!result.started) {
        return send(chatId,
          result.reason === 'another_broadcast_running'
            ? 'Another broadcast is already sending.'
            : 'This broadcast was already started or cancelled.',
          keyboards.backToMenu());
      }
      logger.info('broadcast started', { broadcast_id: id, total: result.total });

      const initialText = `Broadcast #${id} sending: 0/${result.total} delivered (0%), 0 failed so far.`;
      send(chatId, initialText, keyboards.backToMenu()).then(async (msg) => {
        progress.messageId = msg?.message_id ?? null;
        if (progress.messageId == null) return;
        for (const queued of progress.queued) {
          try {
            // eslint-disable-next-line no-await-in-loop
            await onProgress(queued);
          } catch (err) {
            logger.warn('could not update broadcast progress message', { broadcast_id: id, error: err });
          }
        }
      }).catch((err) => logger.warn('could not send initial broadcast progress message', { broadcast_id: id, error: err }));

      return undefined;
    }
    return showMenu(chatId);
  }

  async function handleDestinationAction(adminId, chatId, id, action) {
    const dest = await getActiveById(db, board, id);
    if (!dest) return send(chatId, 'That destination no longer exists.', keyboards.backToMenu());
    if (!action) return showDestination(chatId, id);

    switch (action) {
      case 'on':
      case 'off':
        await updateDestination(db, id, { enabled: action === 'on' }, now());
        logger.info('destination toggled', { destination_id: id, enabled: action === 'on' });
        return showDestination(chatId, id);
      case 'txt':
        adminState.set(adminId, { kind: 'dest_text', destId: id });
        return send(chatId, texts.promptText(dest), keyboards.cancelInput());
      case 'img':
        adminState.set(adminId, { kind: 'dest_image', destId: id, slot: 1 });
        return send(chatId, texts.promptImage(dest), keyboards.cancelInput());
      case 'img2':
        adminState.set(adminId, { kind: 'dest_image', destId: id, slot: 2 });
        return send(chatId, texts.promptImage(dest, 2), keyboards.cancelInput());
      case 'noimg':
        await clearWelcomeImage({ db, destinationId: id, slot: 1, now: now() });
        return showDestination(chatId, id);
      case 'img2rm':
        await clearWelcomeImage({ db, destinationId: id, slot: 2, now: now() });
        return showDestination(chatId, id);
      case 'btns':
      case 'link':
        return send(chatId, texts.buttonsMenu(dest), keyboards.buttonsMenu(dest));
      case 'b1':
      case 'b2':
        adminState.set(adminId, { kind: 'btn_link', destId: id, slot: action === 'b1' ? 1 : 2 });
        return send(chatId, texts.promptButtonLink(dest, action === 'b1' ? 1 : 2), keyboards.cancelInput());
      case 'b1rm':
        await updateDestination(db, id, { extra_url: null, button_label: null }, now());
        return send(chatId, texts.buttonsMenu(await getActiveById(db, board, id)), keyboards.buttonsMenu(await getActiveById(db, board, id)));
      case 'b2rm':
        await updateDestination(db, id, { button2_url: null, button2_label: null }, now());
        return send(chatId, texts.buttonsMenu(await getActiveById(db, board, id)), keyboards.buttonsMenu(await getActiveById(db, board, id)));
      case 'share':
        adminState.set(adminId, { kind: 'btn_share', destId: id });
        return send(chatId, texts.promptShareName(), keyboards.cancelInput());
      case 'sharelink':
        adminState.set(adminId, { kind: 'btn_share_link', destId: id });
        return send(chatId, texts.promptShareLink(dest), keyboards.cancelInput());
      case 'sharerm':
        await updateDestination(db, id, { share_url: null, share_label: null }, now());
        return send(chatId, texts.buttonsMenu(await getActiveById(db, board, id)), keyboards.buttonsMenu(await getActiveById(db, board, id)));
      case 'prev': {
        const vars = buildTemplateVars({
          user: { first_name: 'Alex', last_name: 'Example', username: 'example_user' },
          chat: { title: dest.title, username: dest.username },
        });
        // Sends the preview to the admin's own private chat.
        const result = await sendWelcomeDm({
          api, logger, dest, vars, userChatId: chatId, chatUsername: dest.username ?? null,
          extraMedia: await getExtraMedia(db, dest.id),
          ...(await welcomeMediaOptions(db, board, chatId)),
        });
        return send(chatId,
          result.status === 'sent' ? 'Preview sent above.' : `Preview could not be sent (${result.reason}).`,
          keyboards.destinationDetail(dest));
      }
      case 'backlog': {
        const n = await countBacklog(db, id);
        if (n === 0) return send(chatId, 'No pending backlog here — every past request was already DM\'d or accepted.', keyboards.destinationDetail(dest));
        return send(chatId,
          `${n} old request(s) here never got the welcome DM through. Retry the DM for all of them now? If the DM still fails after retrying, that request is approved anyway (same as new requests).`,
          keyboards.confirmBacklog(id));
      }
      case 'backlogok': {
        const queued = await queueExistingFailedRetries(db, id, { now: now() });
        logger.info('backlog retry queued from panel', { destination_id: id, queued });
        return send(chatId,
          queued > 0
            ? `Queued ${queued} request(s). They'll be retried and accepted automatically over the next minute or two — no need to wait here.`
            : 'Nothing left to queue (someone else may have just triggered this).',
          keyboards.destinationDetail(dest));
      }
      case 'stuckapprove': {
        const n = await countStuckApprovals(db, id);
        if (n === 0) return send(chatId, 'Nothing stuck here — every request whose DM went through was accepted.', keyboards.destinationDetail(dest));
        return send(chatId,
          `${n} request(s) here got the welcome DM but were never accepted in the group — the accept call itself kept failing (rate limit, network, etc). Retry accepting all of them now?`,
          keyboards.confirmStuckApprove(id));
      }
      case 'stuckapproveok': {
        const queued = await queueStuckApprovals(db, id, { now: now() });
        logger.info('stuck-approval retry queued from panel', { destination_id: id, queued });
        return send(chatId,
          queued > 0
            ? `Queued ${queued} request(s) to be accepted. Give it a minute or two.`
            : 'Nothing left to queue (someone else may have just triggered this).',
          keyboards.destinationDetail(dest));
      }
      case 'stats':
        return send(chatId, texts.destinationStats(dest, await buildDestinationStats(db, board, id, now())),
          keyboards.destinationDetail(dest));
      case 'rm':
        return send(chatId,
          `Remove ${dest.title}? It will stop receiving join requests and its slot frees up. Its statistics are kept.`,
          keyboards.confirmRemove(id));
      case 'rmok':
        await archiveDestination(db, id, now());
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
        return send(chatId, texts.stats(await buildStats(db, board, now())), keyboards.backToMenu());
      case 'acc': {
        // Auto-accept: approve each join request 10 seconds after its welcome DM was delivered.
        const on = await isAutoAcceptOn(db, board);
        await setAutoAccept(db, board, !on);
        logger.info('auto-accept toggled', { board, on: !on });
        return showMenu(chatId);
      }
      case 'mp': {
        // Welcome media: no forwarding/saving, and deleted from the user's chat after a minute.
        const on = await isMediaProtectOn(db, board);
        await setMediaProtect(db, board, !on);
        logger.info('welcome media protection toggled', { board, on: !on });
        return showMenu(chatId);
      }
      case 'hist':
        return send(chatId, texts.history(await recentJoinRequests(db, board, { limit: 15 })), keyboards.backToMenu());
      case 'dests': {
        const dests = await listActive(db, board);
        const body = dests.length
          ? `Destinations (${dests.length} of ${config.maxDestinations}). Tap one to configure it.`
          : 'No destinations yet. Use "Add destination".';
        return send(chatId, body, keyboards.destinationList(dests));
      }
      case 'add':
        if (await countActive(db, board) >= config.maxDestinations) {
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
        return send(chatId, texts.promptStart(await getStartMessage(db, board) ?? DEFAULT_START_TEXT), keyboards.cancelInput());
      case 'help':
        return send(chatId, texts.help({
          board,
          botUsername: botInfo.username,
          activeDestinations: await countActive(db, board),
          maxDestinations: config.maxDestinations,
          recipients: await countRecipients(db, board),
          backupConfigured: Boolean(config.backupChannelId),
          schemaVersion: await currentSchemaVersion(db),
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
    isAdmin: async (userId) => isAnyAdmin(db, config.adminId, userId),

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
