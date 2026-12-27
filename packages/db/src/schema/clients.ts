import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { randomHex } from '../utils';

/**
 * Client (customer) grouping. Placeholder for the future client portal:
 * today it only groups projects/servers per customer.
 */
export const clients = sqliteTable('clients', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => randomHex(8)),
  name: text('name').notNull(),
  contact: text('contact'),
  createdAt: text('created_at')
    .notNull()
    .default(sql`(datetime('now'))`),
});
