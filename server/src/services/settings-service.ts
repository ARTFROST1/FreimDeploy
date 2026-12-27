import { eq } from 'drizzle-orm';
import { settings } from '@fd/db';
import type { DbClient } from '@fd/db';
import { sanitizeToken, GITHUB_ONBOARDING_STATES, type GithubOnboardingState } from '@fd/shared';
import { encrypt, decrypt } from '../lib/crypto.js';

/**
 * What `getAllSettings` hands out in place of an encrypted/sensitive value.
 * Exported because the WRITE side has to recognise it: a client that round-trips
 * the settings object back into `PUT /api/settings` must not overwrite the real
 * secret with its own mask (QA F-9 — the convention used to live only in the UI).
 */
export const MASKED_VALUE = '••••••••';

/**
 * Keys that must NEVER leave the server in cleartext, even though they are
 * stored unencrypted (they're server-internal, not user-editable settings).
 * Leaking session_secret lets anyone forge admin cookies; the password hash
 * enables offline cracking. See doc/AUDIT-2026-07-22.md T0.1.
 */
/**
 * Keys `getAllSettings` must never echo, even when stored unencrypted.
 * `totp_recovery_codes` holds hashes rather than plaintext, but they are still
 * bearer-credential material and there is no reason to hand them to a client.
 */
const SENSITIVE_KEYS = new Set([
  'session_secret',
  'admin_password_hash',
  'totp_secret',
  'totp_recovery_codes',
  'setup_token',
  // Stage 6 task 1 review carry-over: the external-watchdog bearer token's
  // hash (backup-health.ts's BACKUP_HEALTH_TOKEN_SETTING_KEY) is stored
  // unencrypted like admin_password_hash — same reasoning, it's a hash, not
  // the secret itself — but was missing from this set, so GET /api/settings
  // echoed it verbatim instead of masking it like every other bearer-hash.
  'backup_health_token_hash',
]);

/** Placeholders shipped in .env.example — accepting one silently is worse than crashing. */
const PLACEHOLDER_KEY_RE = /^change-?me/i;
/**
 * 32 characters. install.sh generates 64 (hex of 32 bytes), but requiring 64
 * would wrongly reject a perfectly good 32-char base64/random key — this check
 * exists to catch the placeholder and obviously-truncated values, not to dictate
 * an encoding.
 */
const MIN_KEY_LEN = 32;

export function getEncryptionKey(): string {
  const key = process.env.ENCRYPTION_KEY;
  if (!key) throw new Error('ENCRYPTION_KEY environment variable is required');
  assertStrongEncryptionKey(key);
  return key;
}

/**
 * Previous key(s), consulted only when the current one does not open a value.
 *
 * Set ENCRYPTION_KEY_OLD during a rotation and remove it afterwards. Its whole
 * purpose is to keep a HALF-FINISHED rotation readable: while
 * `frostdeploy reencrypt` walks the tables, some rows are on the new key and
 * some on the old, and without this the ones not yet converted would be
 * unreadable the moment the env var changed.
 *
 * NOT validated by assertStrongEncryptionKey: it is whatever the old key was,
 * and refusing to load it because it is short would lock the operator out of
 * their own data — the exact opposite of the intent.
 */
export function getFallbackEncryptionKeys(): string[] {
  const old = process.env.ENCRYPTION_KEY_OLD;
  return old ? [old] : [];
}

/**
 * Reject a weak or placeholder ENCRYPTION_KEY.
 *
 * Presence was checked; strength was not. So the literal
 * `change-me-to-32-byte-hex-string` from `.env.example` was accepted, SHA-256'd
 * into a valid-looking AES key, and used to encrypt every SSH private key, PAT
 * and env secret in the DB — with a *publicly known* key (AUDIT MED). Failing
 * loudly at first use is the only safe behaviour: a silent weak key produces
 * ciphertext that looks fine and protects nothing.
 *
 * Only a length/placeholder check, deliberately — this must not become a
 * heuristic that rejects a legitimately random key.
 */
export function assertStrongEncryptionKey(key: string): void {
  if (PLACEHOLDER_KEY_RE.test(key)) {
    throw new Error(
      'ENCRYPTION_KEY is still the .env.example placeholder. Generate a real one: openssl rand -hex 32',
    );
  }
  if (key.length < MIN_KEY_LEN) {
    throw new Error(
      `ENCRYPTION_KEY is too short (${key.length} chars, need >= ${MIN_KEY_LEN}). Generate one with: openssl rand -hex 32`,
    );
  }
}

export function getSetting(db: DbClient, key: string): string | null {
  const row = db.select().from(settings).where(eq(settings.key, key)).get();
  return row?.value ?? null;
}

export function getDecryptedSetting(db: DbClient, key: string): string | null {
  const row = db.select().from(settings).where(eq(settings.key, key)).get();
  if (!row) return null;
  if (row.isEncrypted) {
    return decrypt(row.value, getEncryptionKey(), getFallbackEncryptionKeys());
  }
  return row.value;
}

/**
 * The GitHub token, cleaned on the way out. Sanitising on save is not enough on
 * its own: an install that stored a token before that landed would keep failing
 * every GitHub call with an opaque header error until the admin re-pasted it.
 * Cleaning on read makes those installs recover on the next request instead.
 */
export function getGithubPat(db: DbClient): string | undefined {
  const raw = getDecryptedSetting(db, 'github_pat');
  if (!raw) return undefined;
  const clean = sanitizeToken(raw);
  return clean.length > 0 ? clean : undefined;
}

export function setSetting(db: DbClient, key: string, value: string): void {
  db.insert(settings)
    .values({ key, value, isEncrypted: false })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value, isEncrypted: false },
    })
    .run();
}

/**
 * Remove a setting entirely. Used when disabling TOTP: leaving a stale
 * `totp_secret` row behind would mean a "disabled" factor whose secret is still
 * on disk and still valid if the flag were ever flipped back.
 */
export function deleteSetting(db: DbClient, key: string): void {
  db.delete(settings).where(eq(settings.key, key)).run();
}

export function setEncryptedSetting(db: DbClient, key: string, plaintext: string): void {
  const encrypted = encrypt(plaintext, getEncryptionKey());
  db.insert(settings)
    .values({ key, value: encrypted, isEncrypted: true })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: encrypted, isEncrypted: true },
    })
    .run();
}

/**
 * Store a value that is ALREADY sealed in the `v1.<kid>.…` envelope.
 *
 * Only for copying ciphertext between two places that share the envelope — the
 * owner shadow (`user-service.ts`'s `reconcileOwnerShadow`) mirrors
 * `users.totp_secret_enc` into `settings.totp_secret` this way. Decrypting and
 * re-encrypting would need ENCRYPTION_KEY to be readable on code paths that
 * otherwise never touch secrets (a role change), which turns a key-rotation
 * window into a failed request.
 *
 * Never pass plaintext here — that is `setEncryptedSetting`.
 */
export function setEncryptedSettingRaw(db: DbClient, key: string, ciphertext: string): void {
  db.insert(settings)
    .values({ key, value: ciphertext, isEncrypted: true })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: ciphertext, isEncrypted: true },
    })
    .run();
}

export function getAllSettings(db: DbClient): Record<string, string> {
  const rows = db.select().from(settings).all();
  const result: Record<string, string> = {};
  for (const row of rows) {
    result[row.key] = row.isEncrypted || SENSITIVE_KEYS.has(row.key) ? MASKED_VALUE : row.value;
  }
  return result;
}

export function isSetupCompleted(db: DbClient): boolean {
  return getSetting(db, 'setup_completed') === 'true';
}

export const GITHUB_ONBOARDING_KEY = 'github_onboarding';

/**
 * См. GithubOnboardingState в @fd/shared: нет ключа или мусор в нём → `done`.
 * Это главный инвариант волны — установки, обновившиеся до этой волны, не
 * имеют строки `github_onboarding` вовсе, и им ни в коем случае нельзя
 * показать экран онбординга, который они никогда не проходили.
 */
export function getGithubOnboarding(db: DbClient): GithubOnboardingState {
  const raw = getSetting(db, GITHUB_ONBOARDING_KEY);
  return (GITHUB_ONBOARDING_STATES as readonly string[]).includes(raw ?? '')
    ? (raw as GithubOnboardingState)
    : 'done';
}

export function setGithubOnboarding(db: DbClient, state: GithubOnboardingState): void {
  setSetting(db, GITHUB_ONBOARDING_KEY, state);
}

/**
 * Not a secret — it's the token's own expiry date, stored plain (like
 * platform_domain) so the settings/status routes can read it back cheaply,
 * without a live GitHub call, for the banner shown on every panel load.
 */
export function setGithubPatExpiry(db: DbClient, value: string | null): void {
  setSetting(db, 'github_pat_expires_at', value ?? '');
}

export function getGithubPatExpiry(db: DbClient): string | null {
  const value = getSetting(db, 'github_pat_expires_at');
  return value && value.length > 0 ? value : null;
}

/**
 * Last known validity from validateGithubToken, cached so github-status can
 * answer without a live GitHub call. null means "never validated" (e.g. an
 * install from before this feature, or setup's initial save) — distinct from
 * a known-bad token.
 */
export function setGithubPatValid(db: DbClient, value: boolean | null): void {
  setSetting(db, 'github_pat_valid', value === null ? '' : String(value));
}

export function getGithubPatValid(db: DbClient): boolean | null {
  const value = getSetting(db, 'github_pat_valid');
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}
