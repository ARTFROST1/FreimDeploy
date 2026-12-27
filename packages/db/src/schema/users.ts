import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { randomHex } from '../utils';

/**
 * Panel accounts (task П4).
 *
 * Until migration 0027 the panel had exactly ONE account, and it was not a row
 * at all: the password hash lived in `settings.admin_password_hash` and the
 * second factor in `settings.totp_secret`/`totp_enabled`/`totp_recovery_codes`.
 * That made "who did this" unanswerable and "let the junior deploy, but not
 * touch servers" impossible.
 *
 * The migration backfills a single `owner` row from those settings keys and
 * leaves the keys themselves in place — deliberately. They are the rollback
 * insurance: an operator who downgrades the panel to a pre-wave build must find
 * the CURRENT owner password there, not a stale one. Everything that changes
 * owner credentials therefore writes both sides (see
 * `server/src/services/user-service.ts`'s `syncOwnerShadowSettings`).
 *
 * Anti-brute-force on the second factor (`totpFailedCount`/`totpLockedUntil`)
 * is adapted from dokploy (Apache-2.0):
 * packages/server/src/db/schema/account.ts's `twoFactor`. It sits ON TOP of the
 * existing per-account lockout in `login_attempts`, not instead of it: that one
 * counts every failed stage, this one specifically caps 6-digit-code guessing
 * once the password is already known-good.
 */
/*
 * No separate index on `username`: `.unique()` already creates one
 * (`users_username_unique`), and a second index on the same single column is
 * pure write cost — SQLite will never choose it over the unique one (review M8).
 */
export const users = sqliteTable('users', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => randomHex(16)),
  /** Login name. `^[a-z][a-z0-9_-]{2,31}$`, unique, never reused for display. */
  username: text('username').notNull().unique(),
  /** Human name shown in the UI; falls back to `username` when empty. */
  displayName: text('display_name'),
  /** scrypt, exactly the same `hashPassword`/`verifyPassword` as before. */
  passwordHash: text('password_hash').notNull(),
  /** 'owner' | 'admin' | 'operator' — see packages/shared/src/constants/permissions.ts. */
  role: text('role').notNull().default('operator'),
  /** AES-256-GCM under ENCRYPTION_KEY, same envelope as every other secret. */
  totpSecretEnc: text('totp_secret_enc'),
  totpEnabled: integer('totp_enabled', { mode: 'boolean' }).notNull().default(false),
  /** SHA-256 hashes of one-time recovery codes, one per line. Never plaintext. */
  totpRecoveryCodes: text('totp_recovery_codes'),
  /** Consecutive failed second-factor verifications since the last success. */
  totpFailedCount: integer('totp_failed_count').notNull().default(0),
  /** ISO timestamp; while in the future the second factor refuses every code. */
  totpLockedUntil: text('totp_locked_until'),
  /** Last successfully consumed RFC 6238 counter; prevents replay in ±1 window. */
  totpLastCounter: integer('totp_last_counter'),
  /** Disabled accounts cannot log in and have every live session revoked. */
  disabled: integer('disabled', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at')
    .notNull()
    .default(sql`(datetime('now'))`),
  lastLoginAt: text('last_login_at'),
});
