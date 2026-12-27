import { sqliteTable, text, integer, primaryKey } from 'drizzle-orm/sqlite-core';
import { deployments } from './deployments';

/**
 * Append-only deploy log chunks. Replaces the inline deployments.logs TEXT
 * column and the RAM-only SSE buffer: logs survive control-plane restarts
 * and can be replayed to reconnecting SSE clients.
 */
export const deploymentLogs = sqliteTable(
  'deployment_logs',
  {
    deploymentId: text('deployment_id')
      .notNull()
      .references(() => deployments.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    chunk: text('chunk').notNull(),
  },
  (table) => [primaryKey({ columns: [table.deploymentId, table.seq] })],
);
