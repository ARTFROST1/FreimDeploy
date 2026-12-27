import { randomInt } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { users, type DbClient } from '@fd/db';
import type { PanelUser, Role } from '@fd/shared';
import { hashPassword } from '../lib/crypto.js';
import { setSetting, deleteSetting, setEncryptedSettingRaw } from './settings-service.js';

/**
 * Panel accounts (task П4).
 *
 * Everything here is deliberately boring except two things worth reading before
 * you change them:
 *
 *  1. **The owner shadow.** `settings.admin_password_hash` and the legacy
 *     `totp_*` keys are NOT dead after migration 0027 — nothing reads them any
 *     more, but the panel keeps them mirroring the `owner` account. That is
 *     rollback insurance: downgrading the panel to a pre-wave build must not
 *     resurrect the password the owner changed last week. Letting the two drift
 *     is the one failure mode that turns a rollback into an unauthorised login,
 *     so the mirror lives in ONE place (`reconcileOwnerShadow` below) and every
 *     writer — create, password, 2FA, role, disable, delete — goes through it.
 *  2. **Second-factor lockout.** `totpFailedCount`/`totpLockedUntil` are a
 *     second, narrower lock on top of the per-account lockout in
 *     `login-attempt-service.ts`, not a replacement — schema adapted from
 *     dokploy (Apache-2.0): packages/server/src/db/schema/account.ts.
 */

export type UserRow = typeof users.$inferSelect;

/** The account whose credentials are mirrored into the legacy settings keys. */
export const OWNER_USERNAME = 'owner';

/** Consecutive bad second-factor codes before the factor stops answering. */
export const TOTP_FAIL_THRESHOLD = 5;
/** How long the second factor stays shut after the threshold. */
export const TOTP_LOCK_MS = 15 * 60 * 1000;

export function toPanelUser(row: UserRow): PanelUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    // NOT coerced (review M4). Mapping an unrecognised role onto `operator`
    // contradicts the decision the auth middleware already makes — it passes
    // the stored string through so `roleHasPermission` can fail closed — and it
    // would show an owner a tidy "Оператор" for a row that actually holds
    // nothing. The UI renders whatever is there (`roleLabel` passes unknown
    // values through), which is the honest answer.
    role: row.role,
    disabled: row.disabled,
    totpEnabled: row.totpEnabled,
    createdAt: row.createdAt,
    lastLoginAt: row.lastLoginAt,
  };
}

export function getUserById(db: DbClient, id: string): UserRow | null {
  return db.select().from(users).where(eq(users.id, id)).get() ?? null;
}

export function getUserByUsername(db: DbClient, username: string): UserRow | null {
  return (
    db.select().from(users).where(eq(users.username, username.trim().toLowerCase())).get() ?? null
  );
}

export function listUsers(db: DbClient): PanelUser[] {
  return db
    .select()
    .from(users)
    .all()
    .sort((a, b) => a.username.localeCompare(b.username))
    .map(toPanelUser);
}

export function countUsers(db: DbClient): number {
  return (
    db
      .select({ n: sql<number>`count(*)` })
      .from(users)
      .get()?.n ?? 0
  );
}

/** How many accounts still hold the owner role — the "last owner" guard. */
export function countOwners(db: DbClient): number {
  return (
    db
      .select({ n: sql<number>`count(*)` })
      .from(users)
      .where(eq(users.role, 'owner'))
      .get()?.n ?? 0
  );
}

/**
 * A one-time password handed to a new account, shown exactly once.
 *
 * Generated server-side rather than chosen by whoever creates the account: an
 * admin who picks the password also knows it, so "create a user" would silently
 * be "create a user I can log in as". Uses `randomInt` (CSPRNG) and an alphabet
 * without look-alike characters, because this string gets read off a screen and
 * typed by hand.
 */
const OTP_ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function generateOneTimePassword(length = 20): string {
  let out = '';
  for (let i = 0; i < length; i++) out += OTP_ALPHABET[randomInt(OTP_ALPHABET.length)];
  return out;
}

export class UsernameTakenError extends Error {
  constructor(username: string) {
    super(`Пользователь «${username}» уже существует`);
    this.name = 'UsernameTakenError';
  }
}

export interface CreateUserOptions {
  username: string;
  role: Role;
  displayName?: string | null;
  /** Omit to have one generated and returned. */
  password?: string;
}

export async function createUser(
  db: DbClient,
  opts: CreateUserOptions,
): Promise<{ user: PanelUser; oneTimePassword: string }> {
  const username = opts.username.trim().toLowerCase();
  if (getUserByUsername(db, username)) throw new UsernameTakenError(username);

  const oneTimePassword = opts.password ?? generateOneTimePassword();
  const row = db
    .insert(users)
    .values({
      username,
      displayName: opts.displayName?.trim() || null,
      passwordHash: await hashPassword(oneTimePassword),
      role: opts.role,
    })
    .returning()
    .get();

  reconcileOwnerShadow(db, row);
  return { user: toPanelUser(row), oneTimePassword };
}

/**
 * Create the `owner` row during first-time setup.
 *
 * Migration 0027 backfills the owner from `settings.admin_password_hash`, but a
 * FRESH install runs migrations on boot before that key exists — so the wizard,
 * which is the thing that writes it, also creates the row. Idempotent: re-running
 * setup on an install that somehow already has an owner updates the hash rather
 * than colliding on the unique index.
 */
export function ensureOwnerUser(db: DbClient, passwordHash: string): UserRow {
  const existing = getUserByUsername(db, OWNER_USERNAME);
  const row = existing
    ? db
        .update(users)
        .set({ passwordHash, role: 'owner', disabled: false })
        .where(eq(users.id, existing.id))
        .returning()
        .get()
    : db
        .insert(users)
        .values({
          username: OWNER_USERNAME,
          displayName: 'Владелец',
          passwordHash,
          role: 'owner',
        })
        .returning()
        .get();
  // Review M2: this path used to skip the mirror entirely, so
  // `frostdeploy reset-password` on an install with no owner row wrote a row
  // the rolled-back panel could not see. Every writer goes through
  // `reconcileOwnerShadow` now — that is the whole point of having one.
  reconcileOwnerShadow(db, row);
  return row;
}

export interface UpdateUserPatch {
  displayName?: string | null;
  role?: Role;
  disabled?: boolean;
}

export function updateUser(db: DbClient, id: string, patch: UpdateUserPatch): UserRow | null {
  const current = getUserById(db, id);
  if (!current) return null;
  const next: Partial<UserRow> = {};
  if (patch.displayName !== undefined) next.displayName = patch.displayName?.trim() || null;
  if (patch.role !== undefined) next.role = patch.role;
  if (patch.disabled !== undefined) next.disabled = patch.disabled;
  if (Object.keys(next).length === 0) return current;
  const row = db.update(users).set(next).where(eq(users.id, id)).returning().get();
  // A demotion or a disable of the `owner` row must move the shadow with it —
  // see `reconcileOwnerShadow` (review I2).
  reconcileOwnerShadow(db, row);
  return row;
}

export function deleteUser(db: DbClient, id: string): boolean {
  const doomed = getUserById(db, id);
  const deleted = db.delete(users).where(eq(users.id, id)).run().changes > 0;
  // Deleting the `owner` row leaves the legacy key pointing at a person who no
  // longer has an account. Clearing it is the whole fix (review I2).
  if (deleted && doomed?.username === OWNER_USERNAME) clearOwnerShadow(db);
  return deleted;
}

/** Set a password by hash. Mirrors into the legacy settings key for the owner. */
export function setUserPasswordHash(db: DbClient, id: string, passwordHash: string): void {
  const row = db.update(users).set({ passwordHash }).where(eq(users.id, id)).returning().get();
  reconcileOwnerShadow(db, row ?? null);
}

export async function setUserPassword(db: DbClient, id: string, plain: string): Promise<void> {
  setUserPasswordHash(db, id, await hashPassword(plain));
}

export function recordLogin(db: DbClient, id: string, now: number = Date.now()): void {
  db.update(users)
    .set({ lastLoginAt: new Date(now).toISOString() })
    .where(eq(users.id, id))
    .run();
}

// ─────────────────────────────────────────────────────────────────────────────
// Second-factor material + its lockout. The TOTP semantics live in
// totp-service.ts; this is only the row's storage and counters.
// ─────────────────────────────────────────────────────────────────────────────

export interface TotpMaterial {
  /** Ciphertext (AES-256-GCM envelope), or null to clear. */
  secretEnc: string | null;
  enabled: boolean;
  /** SHA-256 hashes, one per line, or null to clear. */
  recoveryCodes: string | null;
  /** Counter consumed while enabling, or null for a fresh/disabled factor. */
  lastCounter?: number | null;
}

export function setTotpMaterial(db: DbClient, id: string, material: TotpMaterial): void {
  const row = db
    .update(users)
    .set({
      totpSecretEnc: material.secretEnc,
      totpEnabled: material.enabled,
      totpRecoveryCodes: material.recoveryCodes,
      // Any change to the material resets the guessing counters: a re-enrolment
      // must not start life already locked out by the previous secret's misses.
      totpFailedCount: 0,
      totpLockedUntil: null,
      totpLastCounter: material.lastCounter ?? null,
    })
    .where(eq(users.id, id))
    .returning()
    .get();

  reconcileOwnerShadow(db, row ?? null);
}

export function setRecoveryCodes(db: DbClient, id: string, codes: string | null): void {
  const row = db
    .update(users)
    .set({ totpRecoveryCodes: codes })
    .where(eq(users.id, id))
    .returning()
    .get();
  reconcileOwnerShadow(db, row ?? null);
}

export interface TotpLockStatus {
  locked: boolean;
  retryAfterSec: number;
}

export function getTotpLockStatus(
  db: DbClient,
  id: string,
  now: number = Date.now(),
): TotpLockStatus {
  const row = getUserById(db, id);
  if (!row?.totpLockedUntil) return { locked: false, retryAfterSec: 0 };
  const until = Date.parse(row.totpLockedUntil);
  if (!Number.isFinite(until) || until <= now) return { locked: false, retryAfterSec: 0 };
  return { locked: true, retryAfterSec: Math.ceil((until - now) / 1000) };
}

/**
 * Count one bad code. At the threshold the factor shuts for TOTP_LOCK_MS.
 *
 * Why a separate lock at all, when `login_attempts` already locks the account:
 * that one counts every failed stage and unlocks with backoff from one minute,
 * which is generous for a 6-digit code (a million-space secret with a 30-second
 * window). This one is narrow and flat — five misses, quarter of an hour.
 */
export function recordTotpFailure(
  db: DbClient,
  id: string,
  now: number = Date.now(),
): TotpLockStatus {
  const row = getUserById(db, id);
  if (!row) return { locked: false, retryAfterSec: 0 };

  // Serving the lock resets the count (review M1). Without this the counter is
  // cumulative forever: once it has reached the threshold once, EVERY later
  // miss is still at-or-above it, so a single mistyped code fifteen minutes
  // later re-locks the factor for another fifteen — and the account is
  // permanently one typo away from being shut out. The lock is a penalty for a
  // burst, and a burst that has been paid for is over.
  const expired = row.totpLockedUntil !== null && Date.parse(row.totpLockedUntil) <= now;
  const previous = expired ? 0 : row.totpFailedCount;

  const failed = previous + 1;
  const lockedUntil =
    failed >= TOTP_FAIL_THRESHOLD ? new Date(now + TOTP_LOCK_MS).toISOString() : null;
  db.update(users)
    .set({
      totpFailedCount: failed,
      totpLockedUntil: lockedUntil ?? (expired ? null : row.totpLockedUntil),
    })
    .where(eq(users.id, id))
    .run();
  return lockedUntil
    ? { locked: true, retryAfterSec: Math.ceil(TOTP_LOCK_MS / 1000) }
    : { locked: false, retryAfterSec: 0 };
}

export function clearTotpFailures(db: DbClient, id: string): void {
  db.update(users).set({ totpFailedCount: 0, totpLockedUntil: null }).where(eq(users.id, id)).run();
}

// ─────────────────────────────────────────────────────────────────────────────
// Owner shadow — the ONLY writers of the legacy settings keys after 0027.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Keep `settings.admin_password_hash` and the legacy `totp_*` keys in step with
 * the account named `owner`.
 *
 * **Why the mirror exists.** Nothing reads those keys after migration 0027, but
 * a panel rolled back to a pre-wave build reads ONLY them. A stale value there
 * means the OLD password still opens root over SSH on every managed server while
 * the owner believes they rotated it.
 *
 * **Why it is keyed on identity, not on the name (review I2).** The first cut
 * mirrored whenever `username === 'owner'`, which drifted three ways:
 *
 *  - creating an account literally named `owner` with the `operator` role
 *    shadowed a non-owner's password into the owner's slot;
 *  - demoting or disabling the `owner` row left the mirror pointing at
 *    credentials that no longer authorise anything here;
 *  - DELETING the `owner` row left a perfectly live `admin_password_hash`, so a
 *    rolled-back panel would admit a person whose account was removed.
 *
 * So the rule is now one function with one question: *is there, right now, an
 * enabled account named `owner` holding the `owner` role?* If yes, the mirror is
 * its current credentials. If no — for ANY reason — the keys are removed.
 *
 * **What removal means downstream.** A pre-wave panel with no
 * `admin_password_hash` cannot authenticate anyone at all: its login does
 * `passwordHash ? verify(…) : false`, so every attempt is a 401 and the operator
 * has to use `frostdeploy reset-password`. That is a locked door, and a locked
 * door is strictly better than one that opens for someone who was removed.
 */
export function reconcileOwnerShadow(db: DbClient, row: UserRow | null): void {
  // Only the `owner` identity is mirrored; every other account is invisible to
  // the legacy keys, which have room for exactly one credential.
  if (!row || row.username !== OWNER_USERNAME) return;

  if (row.role !== 'owner' || row.disabled) {
    clearOwnerShadow(db);
    return;
  }

  setSetting(db, 'admin_password_hash', row.passwordHash);
  // The ciphertext is copied ACROSS, not decrypted and re-encrypted: it is the
  // same AES-256-GCM envelope on both sides, and re-encrypting would need
  // ENCRYPTION_KEY to be readable on a path (a role change, say) that otherwise
  // never touches secrets — turning a key-rotation window into a failed request.
  if (row.totpSecretEnc) setEncryptedSettingRaw(db, 'totp_secret', row.totpSecretEnc);
  else deleteSetting(db, 'totp_secret');
  setSetting(db, 'totp_enabled', row.totpEnabled ? 'true' : 'false');
  if (row.totpRecoveryCodes) setSetting(db, 'totp_recovery_codes', row.totpRecoveryCodes);
  else deleteSetting(db, 'totp_recovery_codes');
}

/** Remove every legacy credential key. See `reconcileOwnerShadow` for why. */
export function clearOwnerShadow(db: DbClient): void {
  deleteSetting(db, 'admin_password_hash');
  deleteSetting(db, 'totp_secret');
  deleteSetting(db, 'totp_enabled');
  deleteSetting(db, 'totp_recovery_codes');
}
