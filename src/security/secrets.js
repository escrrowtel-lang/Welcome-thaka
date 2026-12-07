// Encryption for bot tokens at rest (AES-256-GCM) and hashing for the admin
// password (scrypt). The encryption key comes from BOT_SECRET_KEY in the
// environment, never from the database, so a copied database file alone
// cannot reveal tokens.

import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);
const ALGO = 'aes-256-gcm';
const KEY_CONTEXT = 'welcome-thaka:token-key:v1';

/** Derives a 32-byte key from BOT_SECRET_KEY. The env value must be long and random. */
export function deriveKey(secret) {
  return createHash('sha256').update(`${KEY_CONTEXT}:${secret}`).digest();
}

/** Returns "v1:<iv>:<tag>:<ciphertext>" (base64 parts). */
export function encryptSecret(key, plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, key, iv);
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':');
}

/** Throws if the value was tampered with or the key is wrong. */
export function decryptSecret(key, blob) {
  const [version, iv, tag, ct] = String(blob).split(':');
  if (version !== 'v1' || !iv || !tag || !ct) throw new Error('unrecognised secret format');
  const decipher = createDecipheriv(ALGO, key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64')), decipher.final()]).toString('utf8');
}

/** Short, non-sensitive hint shown in the panel, e.g. "…k3Qz". */
export function tokenHint(token) {
  const tail = String(token).slice(-4);
  return `…${tail}`;
}

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

/** Returns "scrypt$N$r$p$salt$hash". */
export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scrypt(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

export async function verifyPassword(password, stored) {
  if (!stored) return false;
  const [algo, N, r, p, saltB64, hashB64] = String(stored).split('$');
  if (algo !== 'scrypt') return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scrypt(String(password), Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(N), r: Number(r), p: Number(p),
  });
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
