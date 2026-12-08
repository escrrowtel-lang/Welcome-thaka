import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { deriveKey, encryptSecret, decryptSecret, tokenHint, hashPassword, verifyPassword } from '../src/security/secrets.js';
import { createAdminAuth } from '../src/bot/adminAuth.js';

const SECRET = 'x'.repeat(40);
const TOKEN = '123456789:AAFakeHelperTokenForTests_0123456789';

test('token encryption round-trips and never stores plaintext', async () => {
  const key = deriveKey(SECRET);
  const blob = encryptSecret(key, TOKEN);
  assert.ok(!blob.includes(TOKEN));
  assert.ok(!blob.includes('AAFake'));
  assert.equal(decryptSecret(key, blob), TOKEN);
  // Fresh IV each time: same token, different ciphertext.
  assert.notEqual(encryptSecret(key, TOKEN), blob);
});

test('wrong key or tampered ciphertext is rejected', async () => {
  const blob = encryptSecret(deriveKey(SECRET), TOKEN);
  assert.throws(() => decryptSecret(deriveKey('y'.repeat(40)), blob));
  const parts = blob.split(':');
  parts[3] = Buffer.from('tampered').toString('base64');
  assert.throws(() => decryptSecret(deriveKey(SECRET), parts.join(':')));
});

test('panel shows only the last four characters of a token', async () => {
  assert.equal(tokenHint(TOKEN), '…0123'.replace('0123', TOKEN.slice(-4)));
  assert.ok(!tokenHint(TOKEN).includes('AAFake'));
});

test('admin password is stored as a salted scrypt hash and verified in constant time', async () => {
  const stored = await hashPassword('correct horse battery');
  assert.ok(stored.startsWith('scrypt$'));
  assert.ok(!stored.includes('correct horse'));
  assert.equal(await verifyPassword('correct horse battery', stored), true);
  assert.equal(await verifyPassword('wrong password', stored), false);
  assert.equal(await verifyPassword('anything', null), false);
  const again = await hashPassword('correct horse battery');
  assert.notEqual(again, stored, 'salt differs each time');
});

test('admin session expires and failed attempts lock the panel for a while', async () => {
  let t = 1_000_000;
  const auth = createAdminAuth({ now: () => t });
  assert.equal(auth.isUnlocked(1), false);
  auth.unlock(1);
  assert.equal(auth.isUnlocked(1), true);
  t += 31 * 60 * 1000;
  assert.equal(auth.isUnlocked(1), false, 'session expires after 30 minutes idle');

  for (let i = 0; i < 5; i += 1) auth.recordFailure(1);
  assert.ok(auth.lockedFor(1) > 0, 'locked after five failures');
  t += 16 * 60 * 1000;
  assert.equal(auth.lockedFor(1), 0, 'lock lifts after 15 minutes');
});

test('randomBytes sanity: key derivation depends on the secret', async () => {
  const a = deriveKey(randomBytes(32).toString('hex'));
  const b = deriveKey(randomBytes(32).toString('hex'));
  assert.notDeepEqual(a, b);
});
