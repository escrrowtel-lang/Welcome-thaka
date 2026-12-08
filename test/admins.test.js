import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, testConfig, fakeApi, silentLogger, ADMIN_ID, NOW } from './helpers.js';
import { addExtraAdmin, removeExtraAdmin, listExtraAdmins, isAnyAdmin, AdminError, MAX_EXTRA_ADMINS } from '../src/services/admins.js';
import { createApp } from '../src/app.js';

test('owner can add an extra admin; owner and duplicates are refused', async () => {
  const db = await memoryDb();
  await addExtraAdmin(db, { ownerId: ADMIN_ID, userId: '777001' });
  assert.deepEqual(await listExtraAdmins(db), ['777001']);
  await assert.rejects(() => addExtraAdmin(db, { ownerId: ADMIN_ID, userId: ADMIN_ID }), AdminError);
  await assert.rejects(() => addExtraAdmin(db, { ownerId: ADMIN_ID, userId: '777001' }), /pehle se/);
  await assert.rejects(() => addExtraAdmin(db, { ownerId: ADMIN_ID, userId: '@someone' }), AdminError);
});

test('extra admin limit is enforced', async () => {
  const db = await memoryDb();
  for (let i = 1; i <= MAX_EXTRA_ADMINS; i += 1) await addExtraAdmin(db, { ownerId: ADMIN_ID, userId: String(800000 + i) });
  await assert.rejects(() => addExtraAdmin(db, { ownerId: ADMIN_ID, userId: '999999' }), /Maximum/);
});

test('removing an admin revokes their access', async () => {
  const db = await memoryDb();
  await addExtraAdmin(db, { ownerId: ADMIN_ID, userId: '777002' });
  assert.equal(await isAnyAdmin(db, ADMIN_ID, '777002'), true);
  assert.equal(await removeExtraAdmin(db, '777002'), true);
  assert.equal(await isAnyAdmin(db, ADMIN_ID, '777002'), false);
  assert.equal(await removeExtraAdmin(db, '777002'), false);
});

test('owner is always admin; strangers are not', async () => {
  const db = await memoryDb();
  assert.equal(await isAnyAdmin(db, ADMIN_ID, ADMIN_ID), true);
  assert.equal(await isAnyAdmin(db, ADMIN_ID, '5555'), false);
});

const adminUpdate = (fromId, text) => ({
  update_id: Math.floor(Math.random() * 1e9),
  message: { message_id: 1, date: 1, chat: { id: fromId, type: 'private' }, from: { id: fromId, is_bot: false, first_name: 'A' }, text },
});
const cbUpdate = (fromId, data) => ({
  update_id: Math.floor(Math.random() * 1e9),
  callback_query: { id: 'c', from: { id: fromId, is_bot: false, first_name: 'A' }, message: { message_id: 1, date: 1, chat: { id: fromId, type: 'private' } }, data },
});
const texts = (api) => api.calls.filter((c) => c.method === 'sendMessage').map((c) => c.params.text ?? '');

async function build() {
  const { memoryDb: mk } = { memoryDb };
  const db = await mk();
  const api = fakeApi();
  const app = createApp({ config: testConfig(), db, api, logger: silentLogger, botInfo: { id: 1, username: 'p' }, now: () => NOW, sleep: async () => {} });
  app.auth.unlock(ADMIN_ID);
  app.auth.unlock('777003');
  return { db, api, app };
}


test('extra admin can open the panel; only the owner gets the Admins screen', async () => {
  const { db, api, app } = await build();
  await addExtraAdmin(db, { ownerId: ADMIN_ID, userId: '777003' });
  await app.handleUpdate(adminUpdate(777003, '/admin'));
  assert.ok(texts(api).some((t) => t.includes('Admin panel')), 'extra admin sees the panel');

  api.calls.length = 0;
  await app.handleUpdate(cbUpdate(777003, 'admins'));
  assert.ok(texts(api).some((t) => t.includes('Sirf owner')), 'extra admin is refused the Admins screen');
  assert.ok(!texts(api).some((t) => t.startsWith('Admins\n')));

  api.calls.length = 0;
  await app.handleUpdate(cbUpdate(Number(ADMIN_ID), 'admins'));
  assert.ok(texts(api).some((t) => t.startsWith('Admins')), 'owner sees the Admins screen');
});

test('a stranger is not an admin at all', async () => {
  const { db, api, app } = await build();
  await app.handleUpdate(cbUpdate(5555, 'admins'));
  assert.ok(!texts(api).some((t) => t.includes('Admin') || t.includes('Sirf owner')));
});
