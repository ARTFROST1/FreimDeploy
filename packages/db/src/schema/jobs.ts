import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { projects } from './projects';
import { servers } from './servers';
import { randomHex } from '../utils';

/**
 * Persistent job queue. Replaces the in-process activeDeploys Map +
 * deploy_locks pair. Workers claim jobs atomically and renew a lease;
 * jobs with an expired lease are re-claimable (or failed on startup sweep).
 */
export const jobs = sqliteTable(
  'jobs',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => randomHex(8)),
    type: text('type', {
      enum: ['deploy', 'rollback', 'server_check', 'cleanup', 'backup', 'restore'],
    }).notNull(),
    projectId: text('project_id').references(() => projects.id, {
      onDelete: 'cascade',
    }),
    serverId: text('server_id').references(() => servers.id, {
      onDelete: 'cascade',
    }),
    /** JSON payload; for deploy: { sha, force, triggeredBy, deploymentId } */
    payload: text('payload').notNull(),
    status: text('status', {
      enum: ['queued', 'running', 'success', 'failed', 'cancelled'],
    })
      .notNull()
      .default('queued'),
    leaseExpiresAt: text('lease_expires_at'),
    attempts: integer('attempts').notNull().default(0),
    error: text('error'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    startedAt: text('started_at'),
    finishedAt: text('finished_at'),
  },
  (table) => [
    index('idx_jobs_status_created').on(table.status, table.createdAt),
    index('idx_jobs_project_status').on(table.projectId, table.status),
    index('idx_jobs_server_status').on(table.serverId, table.status),
  ],
);
