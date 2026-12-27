import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { randomHex } from '../utils';

/**
 * Authentication attempt log — the persistence behind brute-force lockout, and
 * the panel's only audit trail for logins.
 *
 * Two findings motivate this table (AUDIT Zone A HIGH + LOW):
 *
 *  1. The rate limiter was an in-memory `Map` keyed on source IP. That is
 *     defeated by anything that changes the key or clears the store: rotating
 *     through a routed IPv6 /64, a handful of proxies, or simply
 *     `systemctl restart frostdeploy` (which the panel itself triggers after a
 *     backup restore). A counter that lives in SQLite and is keyed on the
 *     CREDENTIAL rather than the source survives all of those.
 *
 *  2. Nothing recorded failed logins at all — `middleware/logger.ts` emitted
 *     only `POST /api/auth/login 401` with no IP. An operator could not tell a
 *     three-day distributed guessing campaign from ordinary traffic, before or
 *     after a breach.
 */
export const loginAttempts = sqliteTable(
  'login_attempts',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => randomHex(16)),
    /**
     * Which credential was targeted. The panel has a single admin account, so
     * this is the constant 'admin'; the column exists so the same table can
     * serve future multi-user auth without a migration.
     */
    account: text('account').notNull().default('admin'),
    /** Resolved client IP (un-spoofable socket peer unless behind a declared proxy). */
    ip: text('ip'),
    userAgent: text('user_agent'),
    /** 1 = credentials accepted. Stored as int for SQLite friendliness. */
    ok: integer('ok', { mode: 'boolean' }).notNull().default(false),
    /**
     * Which stage the attempt reached: 'password' | 'totp' | 'recovery' |
     * 'captcha' | 'locked'. Lets the UI distinguish "wrong password" from
     * "password right, second factor wrong" — very different signals.
     */
    stage: text('stage').notNull().default('password'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [
    index('idx_login_attempts_account_created').on(table.account, table.createdAt),
    index('idx_login_attempts_created').on(table.createdAt),
  ],
);
