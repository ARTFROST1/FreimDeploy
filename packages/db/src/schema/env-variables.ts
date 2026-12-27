import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { projects } from './projects';
import { services } from './services';
import { randomHex } from '../utils';

export const envVariables = sqliteTable(
  'env_variables',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => randomHex(8)),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /**
     * Scopes the var to one service; NULL = shared by every service in the
     * project (spec Phase 2 Task 3). Uniqueness of (projectId, serviceId,
     * key) is enforced by a raw-SQL expression index created in migration
     * 0017 — `CREATE UNIQUE INDEX idx_env_variables_scope_key ON
     * env_variables(project_id, COALESCE(service_id, ''), key)` — because
     * SQLite treats NULL != NULL in a UNIQUE index/constraint (D-P2-6), so a
     * plain composite unique on this nullable column would let unlimited
     * project-wide duplicates of the same key through. Drizzle's schema
     * builder can't express a COALESCE expression index, so it's
     * intentionally NOT declared here — see migration 0017's .sql file for
     * the source of truth, and migration-0017-env-service-scope.test.ts for
     * the enforced semantics.
     */
    serviceId: text('service_id').references(() => services.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    encryptedValue: text('encrypted_value').notNull(),
    isSecret: integer('is_secret', { mode: 'boolean' }).notNull().default(true),
    /**
     * When true, this var is injected into the build environment regardless
     * of any FROSTDEPLOY_BUILD_ / PUBLIC_ prefix convention (later tasks wire
     * the actual injection). Persists the same way isSecret does across a
     * setProjectEnvVars full-replace: an explicit value on the incoming var
     * wins, a masked-value row (value unchanged) keeps the prior row's flag,
     * and a brand-new key defaults to false.
     */
    buildExposed: integer('build_exposed', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [index('idx_env_variables_project').on(table.projectId)],
);
