import { sqliteTable, text, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { randomHex } from '../utils';
import { users } from './users';

/**
 * Server-side sessions (AUDIT T2.1). The cookie carries an opaque random token;
 * we store only its SHA-256 hash, so a leaked DB/backup never yields usable
 * tokens. A session can be revoked instantly by deleting its row — that is what
 * logout and "change password → revoke everywhere" rely on, which the previous
 * stateless HMAC token could not do.
 */
export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => randomHex(16)),
    /** SHA-256 (hex) of the raw cookie token — never the token itself. */
    tokenHash: text('token_hash').notNull().unique(),
    /**
     * DEAD COLUMN (task П4, review M3). It has always been written and never
     * read, and once accounts arrived it became actively wrong: a role stored on
     * the session goes stale the moment the account is promoted or demoted,
     * while authorisation reads `users.role` live on every request. Kept in the
     * schema only because migration 0011 shipped it to every installation;
     * nothing writes it any more, so it stays at its DEFAULT.
     */
    role: text('role').notNull().default('admin'),
    /**
     * Which account this session belongs to (task П4, migration 0027).
     *
     * Nullable because the column was added to a live table: every session that
     * existed at migration time is backfilled to the `owner` row, and a session
     * whose user was deleted must not keep the row alive. `on delete cascade`
     * is what makes "delete the account" mean "log that account out everywhere"
     * without a second statement.
     */
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    /** ISO timestamp; a session past this is invalid and swept. */
    expiresAt: text('expires_at').notNull(),
    lastSeenAt: text('last_seen_at'),
    /** Best-effort context for a future "active sessions" view. */
    userAgent: text('user_agent'),
    ip: text('ip'),
  },
  (table) => [index('idx_sessions_expires_at').on(table.expiresAt)],
);
