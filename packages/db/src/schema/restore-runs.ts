import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { randomHex } from '../utils';

/**
 * Granular restore operations (stage 7b — docs/superpowers/plans/
 * 2026-08-16-backups-stage7b-restore.md): one row per attempted restore of a
 * project subtree from a restic snapshot, whatever the outcome. Distinct from
 * `restore_drills` on purpose: a drill restores into scratch to PROVE
 * recoverability and throws the bytes away; a restore run writes into a live
 * project tree at the owner's explicit request.
 *
 * `serverId` is the SOURCE (whose bucket/snapshot), `targetServerId` where
 * the data landed — usually equal, different for restore-to-another-server.
 * `projectSlug` is free text rather than an FK for the same reason
 * `restore_drills.target` is: the restore history must outlive the project
 * row (and the slug may name a project on the TARGET server the panel's
 * `projects` table knows under a different id).
 */
export const restoreRuns = sqliteTable(
  'restore_runs',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => randomHex(8)),
    serverId: text('server_id').notNull(),
    targetServerId: text('target_server_id').notNull(),
    projectSlug: text('project_slug').notNull(),
    /** Relative path inside shared/ that was restored, or null for the whole shared/. */
    subpath: text('subpath'),
    snapshotId: text('snapshot_id').notNull(),
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
    ok: integer('ok', { mode: 'boolean' }).notNull(),
    /** Which stage failed: 'restic_restore', 'sqlite_validate', 'transport', 'apply', … */
    stageFailed: text('stage_failed'),
    details: text('details'),
    filesRestored: integer('files_restored'),
    bytesRestored: integer('bytes_restored'),
    /**
     * §6.17, миграция `0032`: вторая половина ответа хелпера
     * (`{"ok":true,"files":N,"bytes":N,"created":N,"overwritten":N}`), которую
     * панель раньше роняла на пол. Именно эта пара позволяет постфактум
     * сравнить ПЛАН («создано N, перезаписано 0») с ФАКТОМ и увидеть
     * системный перекос dry-run'а: `existing` там считается непривилегированным
     * `find`, и невидимый файл попадает в «создано». `null` — прогон старше
     * колонки, а не ноль.
     */
    filesCreated: integer('files_created'),
    filesOverwritten: integer('files_overwritten'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [index('idx_restore_runs_started').on(table.startedAt)],
);
