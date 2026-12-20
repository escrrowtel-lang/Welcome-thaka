// Admin panel views: message texts and inline keyboards. All callback_data
// values are kept well under Telegram's 64-byte limit.

import { formatKolkata } from '../../time.js';
import { PLACEHOLDERS, DEFAULT_WELCOME_TEXT } from '../../services/welcome.js';

const btn = (text, data) => ({ text, callback_data: data });

/** One line describing the third button: the admin's link, or the Share action. */
const shareLine = (dest) => {
  const name = dest.share_label && dest.share_label.trim() ? dest.share_label : null;
  if (dest.share_url) return `${name ?? '🔗 Link'} → ${dest.share_url}`;
  return `${name ?? '📤 Share'} (Share action: chat share hogi)`;
};

export const keyboards = {
  mainMenu: (autoAcceptOn = false, mediaProtectOn = false) => ({
    inline_keyboard: [
      [btn('📊 Statistics', 'stats'), btn('🧾 Recent requests', 'hist')],
      [btn('🧩 Destinations', 'dests'), btn('➕ Add destination', 'add')],
      [btn('📣 Broadcast', 'bc'), btn('ℹ️ Status & setup', 'help')],
      [btn('👋 Start message', 'start')],
      [btn(autoAcceptOn ? '✅ Auto-accept: ON (tap to turn off)' : '⬜ Auto-accept: OFF (tap to turn on)', 'acc')],
      [btn(mediaProtectOn ? '🔒 Media: no-forward + delete in 1 min: ON' : '🔓 Media: no-forward + delete in 1 min: OFF', 'mp')],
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

  buttonsMenu: (dest) => {
    const rows = [
      [btn(dest.extra_url ? 'Button 1: change' : 'Button 1: set', `d:${dest.id}:b1`)],
      [btn(dest.button2_url ? 'Button 2: change' : 'Button 2: set', `d:${dest.id}:b2`)],
    ];
    const remove = [];
    if (dest.extra_url) remove.push(btn('🗑 Remove 1', `d:${dest.id}:b1rm`));
    if (dest.button2_url) remove.push(btn('🗑 Remove 2', `d:${dest.id}:b2rm`));
    if (remove.length) rows.push(remove);
    rows.push([btn(dest.share_url ? 'Button 3: change link' : 'Button 3: set link', `d:${dest.id}:sharelink`)]);
    const shareRow = [btn('✏️ Button 3 name', `d:${dest.id}:share`)];
    if (dest.share_url) shareRow.push(btn('🗑 Remove 3 link', `d:${dest.id}:sharerm`));
    rows.push(shareRow);
    rows.push([btn('⬅️ Back', `d:${dest.id}`)]);
    return { inline_keyboard: rows };
  },

  destinationDetail: (dest) => ({
    inline_keyboard: [
      [btn(dest.enabled ? '⏸ Disable' : '▶️ Enable', `d:${dest.id}:${dest.enabled ? 'off' : 'on'}`)],
      [btn('✏️ Welcome text', `d:${dest.id}:txt`), btn('🖼 Media 1', `d:${dest.id}:img`), btn('🖼 Media 2', `d:${dest.id}:img2`)],
      [btn('🔘 Buttons', `d:${dest.id}:btns`), btn('👀 Preview DM', `d:${dest.id}:prev`)],
      [btn('🗑 Clear media 1', `d:${dest.id}:noimg`), btn('🗑 Clear media 2', `d:${dest.id}:img2rm`)],
      [btn('🔁 Retry DM + accept old pending', `d:${dest.id}:backlog`)],
      [btn('🔓 Retry stuck approvals (DM sent, never accepted)', `d:${dest.id}:stuckapprove`)],
      [btn('📊 Stats', `d:${dest.id}:stats`)],
      [btn('🗄 Remove (archive)', `d:${dest.id}:rm`)],
      [btn('⬅️ Destinations', 'dests'), btn('⬅️ Main menu', 'menu')],
    ],
  }),

  confirmRemove: (id) => ({
    inline_keyboard: [
      [btn('Yes, remove', `d:${id}:rmok`), btn('No, go back', `d:${id}`)],
    ],
  }),

  confirmBacklog: (id) => ({
    inline_keyboard: [
      [btn('Yes, retry + accept them', `d:${id}:backlogok`), btn('No, go back', `d:${id}`)],
    ],
  }),

  confirmStuckApprove: (id) => ({
    inline_keyboard: [
      [btn('Yes, retry accepting them', `d:${id}:stuckapproveok`), btn('No, go back', `d:${id}`)],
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
  boardLabel: (board) => `Board ${board}`,

  mainMenu: (board, runningBroadcast) => [
    `Board ${board} · admin panel`,
    '',
    'Each destination (group or channel, up to 5) gets a "request received" DM when someone asks to join. Requests are never approved or declined by the bot.',
    runningBroadcast ? '\nA broadcast is currently sending.' : '',
  ].join('\n').trim(),

  stats: (s) => {
    const line = (label, w) => `${label}: ${w.requests} requests (DM sent ${w.dmSent}, failed ${w.dmFailed})`;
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
      lines.push(`• ${d.title}${d.enabled ? '' : ' (disabled)'}: ${w.requests} requests, DM sent ${w.dmSent}, failed ${w.dmFailed}`);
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
      lines.push(`${formatKolkata(r.requested_at)} · ${r.destination_title} · ${who} · ${dm}`);
    }
    return lines.join('\n');
  },

  destinationDetail: (dest, stats) => {
    const media = dest.welcome_image_file_id
      ? `${dest.welcome_media_type === 'video' ? 'video' : 'photo'}${dest.welcome_image_backup_message_id ? ' (backed up)' : ' (no backup)'}`
      : 'none';
    const link1 = dest.extra_url ? `${dest.button_label} → ${dest.extra_url}` : 'none';
    const link2 = dest.button2_url ? `${dest.button2_label} → ${dest.button2_url}` : 'none';
    return [
      `${dest.title}`,
      `Chat ID: ${dest.chat_id}`,
      `Username: ${dest.username ? '@' + dest.username : 'none'}`,
      `Status: ${dest.enabled ? 'enabled' : 'disabled'}`,
      `Welcome media 1: ${media}`,
      `Welcome media 2: ${dest.extra_media ? (dest.extra_media.type === 'video' ? 'video' : 'photo') + (dest.extra_media.backupMessageId ? ' (backed up)' : ' (no backup)') : 'none'}${dest.extra_media && !media.startsWith('none') ? ' · sent as one album with media 1' : ''}`,
      `Button 1 (link): ${link1}`,
      `Button 2 (link): ${link2}`,
      `Button 3: ${shareLine(dest)} (always last)`,
      '',
      'Welcome text:',
      dest.welcome_text && dest.welcome_text.trim() ? dest.welcome_text : `(default) ${DEFAULT_WELCOME_TEXT}`,
      '',
      `Requests: today ${stats.today.requests}, last 7 days ${stats.last7.requests}, lifetime ${stats.lifetime.requests}`,
      `DMs: sent ${stats.lifetime.dmSent}, failed ${stats.lifetime.dmFailed}`,
    ].join('\n');
  },

  destinationStats: (dest, stats) => [
    `${dest.title} · statistics`,
    '',
    `Today: ${stats.today.requests} requests (DM sent ${stats.today.dmSent}, failed ${stats.today.dmFailed})`,
    `Yesterday: ${stats.yesterday.requests} requests (DM sent ${stats.yesterday.dmSent}, failed ${stats.yesterday.dmFailed})`,
    `Last 7 days: ${stats.last7.requests} requests (DM sent ${stats.last7.dmSent}, failed ${stats.last7.dmFailed})`,
    `Lifetime: ${stats.lifetime.requests} requests (DM sent ${stats.lifetime.dmSent}, failed ${stats.lifetime.dmFailed})`,
  ].join('\n'),

  placeholders: () => PLACEHOLDERS.map((p) => `{${p}}`).join(' '),

  promptText: (dest) => [
    `Send the new welcome text for ${dest.title}.`,
    `Placeholders: ${PLACEHOLDERS.map((p) => `{${p}}`).join(' ')}`,
    'Send "-" to restore the default text. Plain text only, up to 1000 characters.',
    'Do not say the request is approved here: it is pending until an administrator approves it in Telegram.',
  ].join('\n'),

  promptImage: (dest, slot = 1) => `Send a photo or a video for welcome media ${slot} of ${dest.title}. ${slot === 2 ? 'Media 1 ke saath dono ek album mein jaayenge, text aur buttons uske baad.' : 'Ek hi media ho to usme text aur buttons dikhenge.'} Send /cancel to stop.`,

  buttonsMenu: (dest) => [
    `Buttons · ${dest.title}`,
    '',
    `Button 1: ${dest.extra_url ? `${dest.button_label} → ${dest.extra_url}` : 'not set'}`,
    `Button 2: ${dest.button2_url ? `${dest.button2_label} → ${dest.button2_url}` : 'not set'}`,
    `Button 3: ${shareLine(dest)}`,
    '',
    'Button 1, 2 aur 3 ke liye pehle link, phir naam poochha jayega.',
    'Button 3 par link na ho to wo Share button hota hai (chat share karta hai). Naam kisi bhi waqt badal sakte hain.',
  ].join('\n'),

  promptButtonLink: (dest, slot) => [
    `Button ${slot} ka link bhejiye (${dest.title}).`,
    'Sirf https links chalenge, jaise https://example.com/rules',
    'Remove karne ke liye "-" bhejiye.',
  ].join('\n'),

  promptButtonName: (slot) => `Ab Button ${slot} ka naam bhejiye (40 characters tak). Ye button par dikhega.`,

  promptShareLink: (dest) => [
    `Button 3 ka link bhejiye (${dest.title}).`,
    'Sirf https links chalenge, jaise https://example.com/rules',
    'Link hatane ke liye "-" bhejiye (wapas Share button ho jayega).',
  ].join('\n'),

  promptShareLinkName: () => 'Ab Button 3 ka naam bhejiye (40 characters tak). Ye button par dikhega.',

  promptShareName: () => 'Share button ka naam bhejiye (40 characters tak). Default par wapas jaane ke liye "-" bhejiye. Share ka kaam hamesha same rahega: chat share hogi.',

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
    'Only users who have messaged this bot privately will receive it.',
  ].join('\n'),

  broadcastPreview: (b, recipients) => [
    `Broadcast draft #${b.id} (${b.kind}). Recipients right now: ${recipients}.`,
    'Preview is shown above. Confirm to start sending, or cancel.',
  ].join('\n'),

  help: (info) => [
    `Board ${info.board} · status & setup`,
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
    'The bot never approves or declines requests. Approve them yourself in Telegram.',
    'Telegram only lets the bot message a user who has started it, or within the window Telegram allows for join requests. Failed DMs are shown in statistics.',
    '',
    `Placeholders for welcome text: ${PLACEHOLDERS.map((p) => `{${p}}`).join(' ')}`,
  ].join('\n'),
};
