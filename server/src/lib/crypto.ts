import {
  createHash,
  randomBytes,
  createCipheriv,
  createDecipheriv,
  timingSafeEqual,
  scrypt,
  scryptSync,
} from 'node:crypto';
import { promisify } from 'node:util';

/**
 * scrypt parameters: N=16384, r=8, p=1 → 128 * N * r = 16 MiB per derivation.
 * OWASP-conformant, and deliberately expensive.
 *
 * `maxmem` must be raised above Node's 32 MiB default headroom explicitly,
 * otherwise a future bump to N throws a confusing ERR_CRYPTO_INVALID_SCRYPT_PARAM.
 */
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const KEY_LEN = 64;

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: typeof SCRYPT_PARAMS,
) => Promise<Buffer>;

/**
 * Password hashing is ASYNC on purpose.
 *
 * `scryptSync` blocks the single Node thread for tens of milliseconds and 16 MiB
 * per call, and it is reachable pre-auth on every login attempt. From a handful
 * of source IPs an attacker could keep it running back-to-back and stall the
 * whole event loop: /health stops answering, in-flight SSE deploy streams hang,
 * and the job worker — same process — is starved mid-deploy on a customer server
 * (AUDIT Zone A MED). The async form hands the work to the libuv threadpool
 * instead.
 */
export async function hashPassword(plain: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(plain, salt, KEY_LEN, SCRYPT_PARAMS);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

/**
 * A well-formed stored hash that matches NOTHING — the constant `verifyPassword`
 * is handed when there is no real hash to check against (task П4, review I1).
 *
 * The panel's login must cost the same whether the account exists, is disabled,
 * or simply had the wrong password: an early `return false` skips the scrypt
 * derivation entirely, and the ~50 ms difference is a perfectly readable answer
 * to "does `ivan` exist?" over a handful of requests. Feeding this value through
 * the normal path does the full derivation and then fails the comparison.
 *
 * Deliberately a literal rather than `hashPasswordSync('…')` at module load:
 * `verifyPassword` only needs the salt and a 64-byte target of the right shape
 * to do its full work, so generating one would buy nothing and would block the
 * event loop on every import (including ~35 test files). The bytes are fixed
 * random values; nothing may ever derive to them, which is the point.
 */
export const DUMMY_PASSWORD_HASH =
  '9f2b1c7a4e6d8035b1a4c9f70e3d2685:' +
  'c1d94a6f0b83e57241ad9c60fe38b2074d5e1a93cb62807f4e5d1a06938bcf72' +
  '5a0e93c14b7d268fa3910c54e872bd06f19a4c37e50d2b8964af1073c5e2098b';

export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  const [saltHex, hashHex] = typeof stored === 'string' ? stored.split(':') : [];
  if (!saltHex || !hashHex) return false;
  const salt = Buffer.from(saltHex, 'hex');
  const storedHash = Buffer.from(hashHex, 'hex');
  const derived = await scryptAsync(plain, salt, KEY_LEN, SCRYPT_PARAMS);
  if (derived.length !== storedHash.length) return false;
  return timingSafeEqual(derived, storedHash);
}

/**
 * Synchronous variants — ONLY for CLI scripts (reset-password, seeds) where
 * blocking is fine and there is no event loop to protect. Never use these in a
 * request path.
 */
export function hashPasswordSync(plain: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(plain, salt, KEY_LEN, SCRYPT_PARAMS);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

function deriveKey(key: string): Buffer {
  // Derive exactly 32 bytes from the hex key string via SHA-256
  return createHash('sha256').update(key).digest();
}

/**
 * Ciphertext envelope: `v1.<kid>.<iv>.<ct>.<tag>`, all base64 except the version
 * and the key id.
 *
 * WHY A KEY ID AND NOT JUST A VERSION. Rotating ENCRYPTION_KEY means decrypting
 * every stored secret with the old key and re-encrypting with the new one. With
 * the previous bare `iv.ct.tag` format that operation was all-or-nothing: half
 * way through, some rows are on the old key and some on the new, nothing says
 * which, and any interruption — a crash, a full disk, Ctrl-C — leaves a database
 * where a portion of the secrets simply cannot be read. That is why rotation was
 * never implemented: there was no safe way to do it.
 *
 * The key id fixes exactly that. It is a truncated fingerprint of the DERIVED key
 * (never the key itself), so each ciphertext says which key opens it. Run rotation
 * with the old key still present in ENCRYPTION_KEY_OLD and both generations stay
 * readable throughout; the process becomes resumable and interruption-safe.
 *
 * Legacy `iv.ct.tag` values are still accepted — see decrypt(). They are upgraded
 * lazily, whenever a value is written again, and wholesale by the re-encrypt
 * command.
 */
const ENVELOPE_VERSION = 'v1';
const KID_LEN = 8;

/** Truncated fingerprint of the derived key. Never reveals key material. */
export function keyId(key: string): string {
  return createHash('sha256').update(deriveKey(key)).digest('hex').slice(0, KID_LEN);
}

export function encrypt(plaintext: string, key: string): string {
  const derivedKey = deriveKey(key);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derivedKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    ENVELOPE_VERSION,
    keyId(key),
    iv.toString('base64'),
    encrypted.toString('base64'),
    tag.toString('base64'),
  ].join('.');
}

/** True when this ciphertext still uses the pre-versioning `iv.ct.tag` layout. */
export function isLegacyCiphertext(encrypted: string): boolean {
  return encrypted.split('.').length === 3;
}

/**
 * Which key id a ciphertext was sealed with, or null for a legacy value.
 * Lets the re-encrypt command skip rows that are already current.
 */
export function ciphertextKeyId(encrypted: string): string | null {
  const parts = encrypted.split('.');
  return parts.length === 5 && parts[0] === ENVELOPE_VERSION ? (parts[1] ?? null) : null;
}

function openEnvelope(ivB64: string, ctB64: string, tagB64: string, key: string): string {
  const decipher = createDecipheriv('aes-256-gcm', deriveKey(key), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return decipher.update(Buffer.from(ctB64, 'base64')) + decipher.final('utf8');
}

/**
 * `fallbackKeys` are tried when the envelope's key id matches none of them and
 * for legacy values — that is what makes a half-finished rotation readable.
 * Callers pass ENCRYPTION_KEY_OLD here; in normal operation it is empty.
 */
export function decrypt(encrypted: string, key: string, fallbackKeys: string[] = []): string {
  const parts = encrypted.split('.');
  const candidates = [key, ...fallbackKeys];

  if (parts.length === 5 && parts[0] === ENVELOPE_VERSION) {
    const [, kid, ivB64, ctB64, tagB64] = parts as [string, string, string, string, string];
    const match = candidates.find((k) => keyId(k) === kid);
    if (match) return openEnvelope(ivB64, ctB64, tagB64, match);
    // Naming the id (not the key) turns "decryption failed" into an actionable
    // message: the operator can tell a wrong key from corrupted data.
    throw new Error(
      `No available key matches ciphertext key id ${kid} — set ENCRYPTION_KEY_OLD to the previous key`,
    );
  }

  if (parts.length === 3) {
    const [ivB64, ctB64, tagB64] = parts as [string, string, string];
    let lastErr: unknown;
    for (const candidate of candidates) {
      try {
        return openEnvelope(ivB64, ctB64, tagB64, candidate);
      } catch (err) {
        // GCM authentication failure just means "wrong key" — legacy values carry
        // no key id, so trying each one is the only way to identify it.
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Decryption failed');
  }

  throw new Error('Invalid encrypted format');
}

export function generateSecret(bytes = 32): string {
  return randomBytes(bytes).toString('hex');
}

/**
 * SHA-256 (hex) of an opaque session token. We store only this hash in the DB,
 * never the raw token, so a leaked DB/backup can't be replayed (AUDIT T2.1).
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function generateApiKey(): string {
  return randomBytes(32).toString('hex');
}

export function hashApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export function verifyApiKey(key: string, storedHash: string): boolean {
  const candidate = Buffer.from(hashApiKey(key), 'hex');
  const stored = Buffer.from(storedHash, 'hex');
  if (candidate.length !== stored.length) return false;
  return timingSafeEqual(candidate, stored);
}
