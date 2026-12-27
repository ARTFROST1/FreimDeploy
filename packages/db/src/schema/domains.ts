import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { DEFAULT_REDIRECT_STATUS } from '@fd/shared';
import { projects } from './projects';
import { randomHex } from '../utils';

export const domains = sqliteTable(
  'domains',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => randomHex(8)),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    domain: text('domain').notNull().unique(),
    isPrimary: integer('is_primary', { mode: 'boolean' }).notNull().default(false),
    sslStatus: text('ssl_status', {
      enum: ['pending', 'provisioning', 'active', 'error'],
    })
      .notNull()
      .default('pending'),
    verifiedAt: text('verified_at'),
    /**
     * When set, this domain does not serve the site — it redirects to another
     * address of the same project. Lets an owner hold example.com and
     * www.example.com and point one at the other, which is what SEO wants:
     * one canonical address, not two serving identical content.
     */
    redirectTo: text('redirect_to'),
    /**
     * 308/301 permanent, 307/302 temporary. **Temporary by default** — see
     * DEFAULT_REDIRECT_STATUS in @fd/shared for why (QA F-43): a permanent
     * redirect is cached by the browser, so a wrong one made while connecting a
     * domain is burned into the owner's browser and the panel looks broken.
     *
     * The default is not decoration: a domain that serves the site still carries
     * a status, and it is the value the panel pre-selects the moment the owner
     * turns that domain into a redirect.
     */
    redirectStatus: integer('redirect_status').notNull().default(DEFAULT_REDIRECT_STATUS),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [index('idx_domains_project').on(table.projectId)],
);
