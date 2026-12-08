import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isSafeHttpsUrl, normalizeButtonLabel, parseChatReference, validateText, UserInputError, LIMITS,
} from '../src/services/validation.js';
import { renderTemplate, buildTemplateVars, buildWelcomePayload } from '../src/services/welcome.js';

test('only absolute https URLs with a real host are accepted', async () => {
  assert.equal(isSafeHttpsUrl('https://example.com/rules'), true);
  for (const bad of ['http://example.com', 'javascript:alert(1)', 'https://localhost', 'https://user:pw@example.com', 'ftp://x.y', '', 'example.com']) {
    assert.equal(isSafeHttpsUrl(bad), false, `accepted ${bad}`);
  }
});

test('button labels are trimmed and limited', async () => {
  assert.equal(normalizeButtonLabel('   Read   the rules  '), 'Read the rules');
  assert.equal(normalizeButtonLabel('   '), null);
  assert.equal(normalizeButtonLabel('x'.repeat(200)).length, LIMITS.BUTTON_LABEL);
});

test('validateText enforces emptiness and length with user-facing errors', async () => {
  assert.throws(() => validateText('   ', 10, 'Text'), UserInputError);
  assert.throws(() => validateText('x'.repeat(11), 10, 'Text'), UserInputError);
  assert.equal(validateText('  hi  ', 10, 'Text'), 'hi');
});

test('chat references: numeric IDs and usernames only', async () => {
  assert.deepEqual(parseChatReference('-1001234567890'), { kind: 'id', value: '-1001234567890' });
  assert.deepEqual(parseChatReference('@my_channel'), { kind: 'username', value: 'my_channel' });
  assert.equal(parseChatReference('https://t.me/my_channel'), null);
  assert.equal(parseChatReference('@x'), null);
  assert.equal(parseChatReference('drop table'), null);
});

test('placeholders are replaced and unknown ones are left unchanged', async () => {
  const vars = buildTemplateVars({
    user: { first_name: 'Ada', last_name: 'Lovelace', username: 'ada' },
    chat: { title: 'Dev Club', username: 'devclub' },
  });
  assert.equal(
    renderTemplate('Hi {first_name} {last_name} ({full_name}, @{username}) for {chat_title} {chat_username} {unknown}', vars),
    'Hi Ada Lovelace (Ada Lovelace, @ada) for Dev Club devclub {unknown}',
  );
});

test('empty optional values render as empty strings', async () => {
  const vars = buildTemplateVars({ user: { first_name: 'Ada' }, chat: { title: 'T' } });
  assert.equal(renderTemplate('[{last_name}][{username}][{chat_username}]', vars), '[][][]');
});

test('welcome payload uses the default text, image and link only when configured', async () => {
  const plain = buildWelcomePayload({ welcome_text: null, welcome_image_file_id: null, button_label: null, extra_url: null }, {});
  assert.match(plain.text, /pending review/);
  assert.equal(plain.mediaFileId, null);
  assert.equal(plain.mediaType, null);
  assert.equal(plain.replyMarkup, null);

  const full = buildWelcomePayload({
    welcome_text: 'Welcome {first_name}', welcome_image_file_id: 'FILE', button_label: 'Rules', extra_url: 'https://example.com',
  }, { first_name: 'Ada' });
  assert.equal(full.text, 'Welcome Ada');
  assert.equal(full.mediaFileId, 'FILE');
  assert.equal(full.mediaType, 'photo');
  // Link 1 row, then the Share row (no username, so the share target is link 1).
  assert.deepEqual(full.replyMarkup.inline_keyboard[0], [{ text: 'Rules', url: 'https://example.com' }]);
  assert.equal(full.replyMarkup.inline_keyboard[1][0].text, '📤 Share');

  const unsafeLink = buildWelcomePayload({ button_label: 'Bad', extra_url: 'http://insecure.example' }, {});
  assert.equal(unsafeLink.replyMarkup, null, 'non-https links never reach a button');
});

test('welcome payload has two link rows then a Share row, with video support', async () => {
  const dest = {
    welcome_text: 'Hi', welcome_image_file_id: 'VID', welcome_media_type: 'video',
    button_label: 'One', extra_url: 'https://example.com/a',
    button2_label: 'Two', button2_url: 'https://example.com/b?x=1&y=2',
    title: 'Dev Club',
  };
  const p = buildWelcomePayload(dest, {}, { chatUsername: 'devclub' });
  assert.equal(p.mediaType, 'video');
  assert.equal(p.mediaFileId, 'VID');
  const rows = p.replyMarkup.inline_keyboard;
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], [{ text: 'One', url: 'https://example.com/a' }]);
  assert.deepEqual(rows[1], [{ text: 'Two', url: 'https://example.com/b?x=1&y=2' }]);
  assert.equal(rows[2][0].text, '📤 Share');
  assert.equal(rows[2][0].url, 'https://t.me/share/url?url=https%3A%2F%2Ft.me%2Fdevclub&text=Dev%20Club');
});

test('Share button has no target without a username or link 1, and unsafe link 2 is dropped', async () => {
  const none = buildWelcomePayload({ title: 'X', button2_label: 'Two', button2_url: 'https://example.com' }, {});
  assert.deepEqual(none.replyMarkup.inline_keyboard, [[{ text: 'Two', url: 'https://example.com' }]]);

  const shareOnly = buildWelcomePayload({ title: 'X', button2_label: 'Two', button2_url: 'http://bad.example' }, {}, { chatUsername: 'g' });
  assert.equal(shareOnly.replyMarkup.inline_keyboard.length, 1);
  assert.equal(shareOnly.replyMarkup.inline_keyboard[0][0].text, '📤 Share');
});

test('admin link lines parse as Label | https link, and reject unsafe links', async () => {
  const { parseLinkLine } = await import('../src/bot/admin/handlers.js');
  assert.deepEqual(parseLinkLine('https://example.com/rules | Read the rules'),
    { label: 'Read the rules', url: 'https://example.com/rules' });
  assert.deepEqual(parseLinkLine('https://example.com'), { label: 'Open link', url: 'https://example.com' });
  assert.equal(parseLinkLine('http://example.com | Plain'), null);
  assert.equal(parseLinkLine('not a url | Label'), null);
});
