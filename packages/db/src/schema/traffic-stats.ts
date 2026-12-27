import { sqliteTable, text, integer, index, unique } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { projects } from './projects';
import { services } from './services';
import { randomHex } from '../utils';

/**
 * One row per (day, project) — daily aggregate of Caddy JSON access-log lines
 * (task П5, ROADMAP §3.5). `day` is a UTC calendar date (`YYYY-MM-DD`), not a
 * timestamp: the daily job (server/src/services/traffic-scheduler.ts) buckets
 * raw log lines by their `ts` field before aggregating, so the row IS the
 * bucket, not a snapshot taken at some instant.
 *
 * `serviceId` is nullable and, as of this migration, ALWAYS null — the same
 * shape as `backup_runs.project_id` (see that schema's own comment): access
 * logs are rendered and read per DOMAIN (server/src/pipeline/caddy-config.ts),
 * and a project's domains are not attributed to one service today
 * (server/src/services/caddy-service.ts's `projectAddresses` mixes the
 * primary service's platform address with project-level custom domains).
 * ROADMAP §9.3 already names the follow-up: "when the parser is built, make
 * it per-service" — the column exists so that follow-up is a backfill, not a
 * migration.
 *
 * `topPathsJson` is a JSON-encoded `Array<{path: string; count: number}>`
 * (top 5, spec) — stored as text for the same reason `services.static_assets`
 * is: no separate table justified for a small, always-read-whole blob.
 */
export const trafficStats = sqliteTable(
  'traffic_stats',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => randomHex(8)),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    serviceId: text('service_id').references(() => services.id, { onDelete: 'cascade' }),
    /** UTC calendar date, `YYYY-MM-DD`. */
    day: text('day').notNull(),
    requests: integer('requests').notNull().default(0),
    bytesOut: integer('bytes_out').notNull().default(0),
    status2xx: integer('status_2xx').notNull().default(0),
    status3xx: integer('status_3xx').notNull().default(0),
    status4xx: integer('status_4xx').notNull().default(0),
    status5xx: integer('status_5xx').notNull().default(0),
    /** JSON array, top 5 paths by request count, e.g. `[{"path":"/","count":42}]`. */
    topPathsJson: text('top_paths_json').notNull().default('[]'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [
    // Идемпотентность суточного джоба: upsert по этой паре (spec).
    unique('uq_traffic_stats_day_project').on(table.day, table.projectId),
    index('idx_traffic_stats_project_day').on(table.projectId, table.day),
  ],
);
