// Admin panel views: message texts and inline keyboards. All callback_data
// values are kept well under Telegram's 64-byte limit.

import { formatKolkata } from '../../time.js';
import { PLACEHOLDERS, DEFAULT_WELCOME_TEXT, DM_RETRY_DELAY_MS, MAX_DM_ATTEMPTS } from '../../services/welcome.js';

const btn = (text, data) => ({ text, callback_data: data });

export const keyboards = {
  mainMenu: () => ({
    inline_keyboard: [
      [btn('📊 Statistics', 'stats'), btn('🧾 Recent requests', 'hist')],
      [btn('🧩 Destinations', 'dests'), btn('➕ Add destination', 'add')],
      [btn('📣 Broadcast', 'bc'), btn('ℹ️ Status & setup', 'help')],
      [btn('👋 Start message', 'start'), btn('🤖 Helper bots', 'bots')],
      [btn('👥 Admins', 'admins')],
    ],
  }),

  backToMenu: () => ({ inline_keyboard: [[btn('⬅️ Main menu', 'menu')]] }),

  destinationList: (destinations) => ({
    inline_keyboard: [
      ...destinations.map((d) => [btn(`${d.enabled ? '🟢' : '⚪'} ${d.title}`.slice(0, 60), `d:${d.id}`)]),
      [btn('⬅️ Main menu', 'menu')],
    ],
  }),

  destinationDetail: (dest, backlog = 0) => ({
    inline_keyboard: [
      [btn(dest.enabled ? '⏸ Disable' : '▶️ Enable', `d:${dest.id}:${dest.enabled ? 'off' : 'on'}`)],
      [btn('✏️ Welcome text', `d:${dest.id}:txt`), btn('🖼 Welcome image', `d:${dest.id}:img`)],
      [btn('🔗 Link & button', `d:${dest.id}:link`), btn('👀 Preview DM', `d:${dest.id}:prev`)],
      [btn('🗑 Clear image', `d:${dest.id}:noimg`), btn('📊 Stats', `d:${dest.id}:stats`)],
      [btn(dest.auto_accept_on_dm_failure
        ? '🔕 Auto-accept if DM fails: ON'
        : '🔔 Auto-accept if DM fails: OFF', `d:${dest.id}:${dest.auto_accept_on_dm_failure ? 'aa0' : 'aa1'}`)],
      ...(dest.auto_accept_on_dm_failure && backlog > 0
        ? [[btn(`🔁 Process ${backlog} pending request(s) now`, `d:${dest.id}:bl`)]]
        : []),
      [btn('🗄 Remove (archive)', `d:${dest.id}:rm`)],
      [btn('⬅️ Destinations', 'dests'), btn('⬅️ Main menu', 'menu')],
    ],
  }),

  confirmRemove: (id) => ({
    inline_keyboard: [
      [btn('Yes, remove', `d:${id}:rmok`), btn('No, go back', `d:${id}`)],
    ],
  }),

  broadcastPreview: (id) => ({
    inline_keyboard: [
      [btn('✅ Send to all reachable users', `bc:ok:${id}`)],
      [btn('✖️ Cancel', `bc:no:${id}`)],
    ],
  }),

  cancelInput: () => ({ inline_keyboard: [[btn('✖️ Cancel', 'cancel')]] }),
};

export const texts = {
  mainMenu: (runningBroadcast) => [
    'Admin panel',
    '',
    'Each destination (group or channel, up to 5) gets a "request received" DM when someone asks to join. Requests are never declined by the bot, and are approved only by an admin in Telegram — unless a destination has "Auto-accept if DM fails" turned on, in which case a request whose DM still cannot be delivered after a retry is approved automatically.',
    runningBroadcast ? '\nA broadcast is currently sending.' : '',
  ].join('\n').trim(),

  stats: (s) => {
    const line = (label, w) => `${label}: ${w.requests} requests (DM sent ${w.dmSent}, failed ${w.dmFailed}${w.autoAccepted ? `, auto-accepted ${w.autoAccepted}` : ''})`;
    const lines = [
      'Statistics (Asia/Kolkata days)',
      '',
      line('Today', s.overall.today),
      line('Yesterday', s.overall.yesterday),
      line('Last 7 days', s.overall.last7),
      line('Lifetime', s.overall.lifetime),
      '',
      'Per destination (lifetime):',
    ];
    if (s.destinations.length === 0) lines.push('No active destinations.');
    for (const d of s.destinations) {
      const w = d.stats.lifetime;
      lines.push(`• ${d.title}${d.enabled ? '' : ' (disabled)'}: ${w.requests} requests, DM sent ${w.dmSent}, failed ${w.dmFailed}${w.autoAccepted ? `, auto-accepted ${w.autoAccepted}` : ''}`);
    }
    return lines.join('\n');
  },

  history: (rows) => {
    if (rows.length === 0) return 'No join requests recorded yet.';
    const lines = ['Recent join requests (newest first)', ''];
    for (const r of rows) {
      const who = r.username ? `@${r.username}` : `user ${r.user_id}`;
      const dm = r.dm_status === 'sent' ? 'DM sent'
        : r.dm_status === 'failed' ? `DM failed (${r.dm_reason})`
          : r.dm_status === 'skipped' ? `DM skipped (${r.dm_reason})` : 'DM pending';
      const autoAccepted = r.auto_accepted_at ? ', auto-accepted' : '';
      lines.push(`${formatKolkata(r.requested_at)} · ${r.destination_title} · ${who} · ${dm}${autoAccepted}`);
    }
    return lines.join('\n');
  },

  destinationDetail: (dest, stats, backlog = 0) => {
    const media = dest.welcome_image_file_id
      ? `${dest.welcome_media_type === 'video' ? 'video' : 'photo'}${dest.welcome_image_backup_message_id ? ' (backed up)' : ' (no backup)'}`
      : 'none';
    const link1 = dest.extra_url ? `${dest.button_label || 'Open'} → ${dest.extra_url}` : 'none';
    const link2 = dest.button2_url ? `${dest.button2_label || 'Open'} → ${dest.button2_url}` : 'none';
    return [
      `${dest.title}`,
      `Chat ID: ${dest.chat_id}`,
      `Username: ${dest.username ? '@' + dest.username : 'none'}`,
      `Status: ${dest.enabled ? 'enabled' : 'disabled'}`,
      `Welcome media: ${media}`,
      `Button 1 (link): ${link1}`,
      `Button 2 (link): ${link2}`,
      'Button 3: Share (always last, when a target exists)',
      `Auto-accept if DM fails: ${dest.auto_accept_on_dm_failure ? 'on' : 'off'}${dest.auto_accept_on_dm_failure ? ` (after ${MAX_DM_ATTEMPTS} delivery attempts, ~${Math.round(DM_RETRY_DELAY_MS / 1000)}s apart)` : ''}`,
      ...(backlog > 0 ? [`Pending from before (never DM'd successfully, still unapproved): ${backlog}${dest.auto_accept_on_dm_failure ? ' — use the button below to process them now' : ' — turn auto-accept on to process them'}`] : []),
      '',
      'Welcome text:',
      dest.welcome_text && dest.welcome_text.trim() ? dest.welcome_text : `(default) ${DEFAULT_WELCOME_TEXT}`,
      '',
      `Requests: today ${stats.today.requests}, last 7 days ${stats.last7.requests}, lifetime ${stats.lifetime.requests}`,
      `DMs: sent ${stats.lifetime.dmSent}, failed ${stats.lifetime.dmFailed}`,
    ].join('\n');
  },

  destinationStats: (dest, stats) => {
    const line = (label, w) => `${label}: ${w.requests} requests (DM sent ${w.dmSent}, failed ${w.dmFailed}${w.autoAccepted ? `, auto-accepted ${w.autoAccepted}` : ''})`;
    return [
      `${dest.title} · statistics`,
      '',
      line('Today', stats.today),
      line('Yesterday', stats.yesterday),
      line('Last 7 days', stats.last7),
      line('Lifetime', stats.lifetime),
    ].join('\n');
  },

  placeholders: () => PLACEHOLDERS.map((p) => `{${p}}`).join(' '),

  promptText: (dest) => [
    `Send the new welcome text for ${dest.title}.`,
    `Placeholders: ${PLACEHOLDERS.map((p) => `{${p}}`).join(' ')}`,
    'Send "-" to restore the default text. Plain text only, up to 1000 characters.',
    'Do not say the request is approved here: it is pending until an administrator approves it in Telegram.',
  ].join('\n'),

  promptImage: (dest) => `Send a photo or a video to use as the welcome message media for ${dest.title}. Send /cancel to stop.`,

  promptLink: (dest) => [
    `Send the link buttons for ${dest.title}, one per line, as Label | link.`,
    'Line 1: https://example.com/rules | Read the rules',
    'Line 2 (optional): https://example.com/join | Join us',
    'Only https links are accepted. Send "-" to remove both link buttons.',
    'A Share button is added automatically below them.',
  ].join('\n'),

  promptAddDestination: () => [
    'Send the chat for this destination. You can send:',
    '• a username such as @mychannel (public chats only), or',
    '• the numeric chat ID such as -1001234567890, or',
    '• forward any message from the group or channel to this chat.',
    '',
    'The bot must already be an administrator there with "Invite Users via Link" permission.',
  ].join('\n'),

  promptStart: (current) => [
    'Send the message users get when they send /start to this bot.',
    `Placeholders: {first_name} {last_name} {full_name} {username}`,
    'Send "-" to restore the default. Plain text, up to 1000 characters.',
    '',
    'Current message:',
    current ?? '(default)',
  ].join('\n'),

  promptBroadcast: () => [
    'Send the broadcast as a text message, or as a photo with a caption.',
    'You will see a preview and must confirm before anything is sent.',
    'Recipients: anyone who has messaged this bot directly, plus anyone whose welcome DM after a join request was actually delivered.',
  ].join('\n'),

  broadcastPreview: (b, recipients) => [
    `Broadcast draft #${b.id} (${b.kind}). Recipients right now: ${recipients}.`,
    'Preview is shown above. Confirm to start sending, or cancel.',
  ].join('\n'),

  help: (info) => [
    'Status & setup',
    '',
    `Bot: @${info.botUsername}`,
    `Active destinations: ${info.activeDestinations} of ${info.maxDestinations}`,
    `Reachable users for broadcasts: ${info.recipients}`,
    `Backup channel: ${info.backupConfigured ? 'configured' : 'not configured (welcome images are stored by file ID only)'}`,
    `Database schema version: ${info.schemaVersion}`,
    '',
    'Setup for each group or channel:',
    '1. Add the bot as an administrator.',
    '2. Give it "Invite Users via Link" (can_invite_users). The bot checks this before it will add a chat.',
    '3. Turn on "Request admin approval" on the invite link you share. Join requests only exist when that setting is on.',
    '4. Add the chat here with "Add destination".',
    '',
    'The bot never declines requests, and approves them itself only for a destination where you turned on "Auto-accept if DM fails" (per-destination button) — otherwise approve them yourself in Telegram.',
    'Telegram only lets the bot message a user who has started it, or within the window Telegram allows for join requests. Failed DMs are shown in statistics.',
    '',
    `Placeholders for welcome text: ${PLACEHOLDERS.map((p) => `{${p}}`).join(' ')}`,
  ].join('\n'),
};
