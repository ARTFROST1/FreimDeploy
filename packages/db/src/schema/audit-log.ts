import { sqliteTable, text, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { randomHex } from '../utils';
import { users } from './users';

/**
 * Security-relevant actions, dot-namespaced (task П4).
 *
 * Two shapes matter here and both are deliberate:
 *
 *  - `username` is DENORMALISED next to the FK. The FK is `on delete set null`,
 *    so deleting an account does not erase what it did — the row keeps the name
 *    it acted under. An audit trail that vanishes with the accused is not one.
 *  - `details` is JSON and must NEVER contain secrets: no passwords, tokens,
 *    private keys, webhook secrets, or env-var VALUES (the key name is fine).
 *    `server/src/services/audit-service.ts` redacts by key name as a backstop,
 *    but the contract is on the caller.
 *
 * Write path is best-effort and never throws — donor principle from coolify
 * (Apache-2.0): bootstrap/helpers/audit.php's `auditLog`. A failing audit write
 * must not fail the request it describes.
 */
export const auditLog = sqliteTable(
  'audit_log',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => randomHex(16)),
    /** UTC `YYYY-MM-DD HH:MM:SS`, same shape as `login_attempts.created_at`. */
    ts: text('ts')
      .notNull()
      .default(sql`(datetime('now'))`),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    /** Survives the user row; 'system' for actions with no session behind them. */
    username: text('username').notNull().default('system'),
    /** Dot notation: `auth.login`, `user.created`, `env.revealed`, … */
    event: text('event').notNull(),
    ip: text('ip'),
    /** JSON object, secrets stripped. Null when there is nothing to add. */
    details: text('details'),
  },
  (table) => [index('idx_audit_log_ts').on(table.ts), index('idx_audit_log_event').on(table.event)],
);
