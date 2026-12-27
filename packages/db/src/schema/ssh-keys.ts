import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { randomHex } from '../utils';

export const sshKeys = sqliteTable('ssh_keys', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => randomHex(8)),
  name: text('name').notNull(),
  /** AES-256-GCM encrypted PEM (same ENCRYPTION_KEY as env vars) */
  encryptedPrivateKey: text('encrypted_private_key').notNull(),
  publicKey: text('public_key').notNull(),
  createdAt: text('created_at')
    .notNull()
    .default(sql`(datetime('now'))`),
});
