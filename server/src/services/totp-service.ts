import type { DbClient } from '@fd/db';
import { users } from '@fd/db';
import { and, eq, isNull, lt, or } from 'drizzle-orm';
import { BRAND_NAME } from '@fd/shared';
import {
  generateRecoveryCodes,
  generateTotpSecret,
  normalizeRecoveryCode,
  totpUri,
  matchingTotpCounter,
} from '../lib/totp.js';
import { hashApiKey, verifyApiKey, encrypt, decrypt } from '../lib/crypto.js';
import { getEncryptionKey, getFallbackEncryptionKeys } from './settings-service.js';
import {
  getUserById,
  setTotpMaterial,
  setRecoveryCodes,
  recordTotpFailure,
  clearTotpFailures,
  getTotpLockStatus,
  type UserRow,
} from './user-service.js';

/**
 * Second factor, PER ACCOUNT since task П4.
 *
 * Storage moved from three `settings` keys to three columns on the user's row
 * (`totp_secret_enc`, `totp_enabled`, `totp_recovery_codes`) — same material,
 * same rules:
 *  - the secret is AES-256-GCM under ENCRYPTION_KEY, exactly the envelope every
 *    other secret uses (so `server/scripts/reencrypt.ts` must know about the
 *    column — a key rotation that forgets it silently bricks every 2FA login);
 *  - `enabled` stays a separate flag, so a half-finished enrolment (secret
 *    generated, QR shown, code never confirmed) cannot lock anyone out;
 *  - recovery codes are SHA-256 hashes only, one per line.
 *
 * New in П4: verification failures are counted (`totpFailedCount`) and the
 * factor shuts for 15 minutes after five of them — see user-service.
 */

/**
 * Подпись, под которой запись видна в приложении-аутентификаторе — чистый
 * текст для человека: в HMAC не участвует, кодов не меняет. Уже заведённые
 * записи в чужих приложениях остаются со старой подписью, переименовать их
 * задним числом нельзя и не нужно.
 */
const ISSUER = BRAND_NAME;

export function isTotpEnabledForUser(db: DbClient, userId: string): boolean {
  return getUserById(db, userId)?.totpEnabled ?? false;
}

/** True once a secret exists, whether or not enrolment was confirmed. */
export function hasTotpSecret(db: DbClient, userId: string): boolean {
  return Boolean(getUserById(db, userId)?.totpSecretEnc);
}

export interface TotpSetup {
  secret: string;
  uri: string;
}

/**
 * Begin enrolment: generate a fresh secret and return it plus the otpauth URI
 * for the QR code. Deliberately does NOT enable the factor — `enableTotp` does
 * that only after the operator proves the authenticator is working.
 *
 * Re-running this before confirmation replaces the pending secret, which is the
 * behaviour you want when someone abandons a half-finished setup.
 */
export function beginTotpSetup(db: DbClient, userId: string): TotpSetup {
  const user = getUserById(db, userId);
  if (!user) throw new Error(`No such user: ${userId}`);
  const secret = generateTotpSecret();
  setTotpMaterial(db, userId, {
    secretEnc: encrypt(secret, getEncryptionKey()),
    enabled: false,
    recoveryCodes: null,
  });
  return {
    secret,
    uri: totpUri({ secretBase32: secret, issuer: ISSUER, account: user.username }),
  };
}

export function getTotpSecret(db: DbClient, userId: string): string | null {
  return decryptSecret(getUserById(db, userId));
}

function decryptSecret(user: UserRow | null): string | null {
  if (!user?.totpSecretEnc) return null;
  return decrypt(user.totpSecretEnc, getEncryptionKey(), getFallbackEncryptionKeys());
}

/**
 * Confirm enrolment with a live code, then hand back one-time recovery codes.
 *
 * The codes are returned exactly once, in plaintext, and only their hashes are
 * kept — same contract as the portal API key. If the operator loses them they
 * must re-enrol.
 */
export function enableTotp(
  db: DbClient,
  userId: string,
  code: string,
): { ok: false } | { ok: true; recoveryCodes: string[] } {
  const user = getUserById(db, userId);
  const secret = decryptSecret(user);
  if (!user || !secret) return { ok: false };
  const counter = matchingTotpCounter(secret, code);
  if (counter === null) return { ok: false };

  const codes = generateRecoveryCodes();
  setTotpMaterial(db, userId, {
    secretEnc: user.totpSecretEnc,
    enabled: true,
    recoveryCodes: codes.map((c) => hashApiKey(normalizeRecoveryCode(c))).join('\n'),
    // Enrolment proves the authenticator works; it is not a login assertion.
    // Leave the replay counter empty so the same still-visible code may be
    // used for the first login, then consumed there.
    lastCounter: null,
  });
  return { ok: true, recoveryCodes: codes };
}

/** Turn the factor off and clear all associated material. */
export function disableTotp(db: DbClient, userId: string): void {
  setTotpMaterial(db, userId, {
    secretEnc: null,
    enabled: false,
    recoveryCodes: null,
  });
}

export interface TotpVerdict {
  ok: boolean;
  /** True when the factor refused because it is locked, not because of the code. */
  locked: boolean;
  retryAfterSec: number;
}

/**
 * Verify a submitted second factor (code or recovery code) for one account,
 * applying the failure counter.
 *
 * The lock is checked FIRST and answers without touching the secret, so a locked
 * factor costs an attacker the same whatever they send.
 */
export function verifySecondFactor(
  db: DbClient,
  userId: string,
  input: { totpCode?: string; recoveryCode?: string },
  now: number = Date.now(),
): TotpVerdict {
  const lock = getTotpLockStatus(db, userId, now);
  if (lock.locked) return { ok: false, locked: true, retryAfterSec: lock.retryAfterSec };

  const ok = input.recoveryCode
    ? consumeRecoveryCode(db, userId, input.recoveryCode)
    : verifyUserTotp(db, userId, input.totpCode ?? '');

  if (ok) {
    clearTotpFailures(db, userId);
    return { ok: true, locked: false, retryAfterSec: 0 };
  }
  const after = recordTotpFailure(db, userId, now);
  return { ok: false, locked: after.locked, retryAfterSec: after.retryAfterSec };
}

export function verifyUserTotp(db: DbClient, userId: string, code: string): boolean {
  const secret = getTotpSecret(db, userId);
  if (!secret) return false;
  const counter = matchingTotpCounter(secret, code);
  if (counter === null) return false;
  const consumed = db
    .update(users)
    .set({ totpLastCounter: counter })
    .where(
      and(
        eq(users.id, userId),
        or(isNull(users.totpLastCounter), lt(users.totpLastCounter, counter)),
      ),
    )
    .run();
  return consumed.changes === 1;
}

export function remainingRecoveryCodes(db: DbClient, userId: string): number {
  const raw = getUserById(db, userId)?.totpRecoveryCodes;
  if (!raw) return 0;
  return raw.split('\n').filter(Boolean).length;
}

/**
 * Verify a recovery code and BURN it.
 *
 * Single-use is the whole security property: without removal, one leaked code
 * would be a permanent 2FA bypass. Comparison goes through `verifyApiKey`, which
 * is constant-time.
 */
export function consumeRecoveryCode(db: DbClient, userId: string, submitted: string): boolean {
  const raw = getUserById(db, userId)?.totpRecoveryCodes;
  if (!raw) return false;

  const normalized = normalizeRecoveryCode(submitted);
  if (normalized.length === 0) return false;

  const hashes = raw.split('\n').filter(Boolean);
  const remaining: string[] = [];
  let matched = false;

  for (const hash of hashes) {
    // Check every entry even after a hit so the loop's cost does not reveal
    // which code matched.
    if (!matched && verifyApiKey(normalized, hash)) {
      matched = true;
      continue; // burn it: not copied into `remaining`
    }
    remaining.push(hash);
  }

  if (matched) setRecoveryCodes(db, userId, remaining.join('\n'));
  return matched;
}

export interface TotpStatus {
  enabled: boolean;
  pendingSetup: boolean;
  recoveryCodesRemaining: number;
}

export function getTotpStatus(db: DbClient, userId: string): TotpStatus {
  const user = getUserById(db, userId);
  const enabled = user?.totpEnabled ?? false;
  return {
    enabled,
    pendingSetup: !enabled && Boolean(user?.totpSecretEnc),
    recoveryCodesRemaining: enabled ? remainingRecoveryCodes(db, userId) : 0,
  };
}
