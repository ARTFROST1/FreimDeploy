import {
  createHash,
  randomBytes,
  createCipheriv,
  createDecipheriv,
  timingSafeEqual,
  scrypt,
} from 'node:crypto';
import { promisify } from 'node:util';

// Promisified scrypt — NOT `scryptSync`. These parameters cost ~16 MB and
// tens of milliseconds per derivation, and login is a PRE-AUTH endpoint: with
// the synchronous variant an unauthenticated flood of login attempts pins the
// single event loop of this multi-tenant process and stops serving EVERY
// client (audit finding: «синхронный scryptSync … блокирует event loop …
// вызывается pre-auth неограниченно»). The async form hands the work to the
// libuv threadpool instead, so the loop keeps accepting requests while a
// derivation runs. Both `hashPassword` and `verifyPassword` are therefore
// async — every call site must await them.
const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number },
) => Promise<Buffer>;

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;
const SCRYPT_KEYLEN = 64;

export async function hashPassword(plain: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(plain, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  const [saltHex, hashHex] = stored.split(':');
  if (!saltHex || !hashHex) return false;
  const salt = Buffer.from(saltHex, 'hex');
  const storedHash = Buffer.from(hashHex, 'hex');
  const derived = await scryptAsync(plain, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
  if (derived.length !== storedHash.length) return false;
  return timingSafeEqual(derived, storedHash);
}

/**
 * A structurally valid but meaningless scrypt hash: 16 zero bytes of salt, 64
 * zero bytes of "digest". Nothing verifies against it, but handing it to
 * `verifyPassword` still runs the FULL derivation — which is exactly the
 * point, see the dummy-hash comment in routes/auth.ts. A literal constant
 * rather than a `hashPassword()` call at import time, so module load costs
 * nothing.
 */
export const DUMMY_PASSWORD_HASH = `${'0'.repeat(32)}:${'0'.repeat(128)}`;

function deriveKey(key: string): Buffer {
  return createHash('sha256').update(key).digest();
}

export function encrypt(plaintext: string, key: string): string {
  const derivedKey = deriveKey(key);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derivedKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${encrypted.toString('base64')}.${tag.toString('base64')}`;
}

export function decrypt(encrypted: string, key: string): string {
  const parts = encrypted.split('.');
  if (parts.length !== 3) throw new Error('Invalid encrypted format');
  const [ivB64, ciphertextB64, tagB64] = parts as [string, string, string];
  const derivedKey = deriveKey(key);
  const iv = Buffer.from(ivB64, 'base64');
  const ciphertext = Buffer.from(ciphertextB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', derivedKey, iv);
  decipher.setAuthTag(tag);
  return decipher.update(ciphertext) + decipher.final('utf8');
}

export function generateSecret(bytes = 32): string {
  return randomBytes(bytes).toString('hex');
}
