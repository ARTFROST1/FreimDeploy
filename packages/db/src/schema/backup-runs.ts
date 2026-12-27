import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { servers } from './servers';
import { projects } from './projects';
import { randomHex } from '../utils';

/**
 * One row per backup agent run, recorded from `restic backup --json`
 * (spec §12.1). Stage 4 orchestration writes these after each `fd-backup@`
 * unit completes (see server/src/services/backup-orchestrator.ts, stage-4
 * task 2) — this migration only lays down the table.
 *
 * `projectId` is nullable on purpose, and today it is ALWAYS null for both
 * scopes: a `scope='platform'` run snapshots the panel host itself, not any
 * single project; a `scope='sites'` run (server/src/services/backup-
 * orchestrator.ts's runBackupJob, driven by scripts/fd-backup's
 * `gather_sites`) backs up every project under the server's sites root in
 * ONE restic snapshot, not one project at a time — there is no per-project
 * backup run to attach a `projectId` to yet. The column exists for a future
 * per-project scenario (e.g. an on-demand "back up just this site" run);
 * until that lands, stage-4/stage-5 API and UI work must not assume
 * `backup_runs` rows carry a real per-project association for `sites`.
 */
export const backupRuns = sqliteTable(
  'backup_runs',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => randomHex(8)),
    serverId: text('server_id')
      .notNull()
      .references(() => servers.id, { onDelete: 'cascade' }),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    scope: text('scope', { enum: ['platform', 'sites'] }).notNull(),
    /** restic instance/repo name the agent backed up, e.g. site slug or 'platform'. */
    instance: text('instance').notNull(),
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
    ok: integer('ok', { mode: 'boolean' }).notNull(),
    exitCode: integer('exit_code'),
    /** restic short snapshot id; null until a snapshot is actually created. */
    snapshotId: text('snapshot_id'),
    bytesAdded: integer('bytes_added'),
    filesNew: integer('files_new'),
    filesChanged: integer('files_changed'),
    error: text('error'),
    /** JSON manifest of a platform-scope snapshot (spec §10), null for sites runs. */
    manifestJson: text('manifest_json'),
    /**
     * True for a run triggered by `runPredeploySnapshot` right before a
     * deploy (server/src/services/backup-deploy-lock.ts, stage-4 task 4),
     * false for the daily scheduler's runs (server/src/services/backup-
     * scheduler.ts) and manual on-demand runs. Added migration 0023 as a
     * stage-4 follow-up: before this column, a predeploy run had no
     * correlation key of its own in `backup_runs` — only `jobs.payload`
     * carried the `predeploy: true` flag — so stage 5's 21-day predeploy
     * retention would have had to join `backup_runs` to `jobs` by
     * approximate timestamp instead of reading a real column.
     */
    predeploy: integer('predeploy', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [
    index('idx_backup_runs_server_started').on(table.serverId, table.startedAt),
    index('idx_backup_runs_scope_started').on(table.scope, table.startedAt),
  ],
);
