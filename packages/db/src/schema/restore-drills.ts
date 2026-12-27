import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { randomHex } from '../utils';

/**
 * Daily restore drill results (spec §12.2). Not populated before stage 6
 * (the drill runner doesn't exist yet) — the table is created now, alongside
 * `backup_runs`, so stage 6 doesn't need another migration for it.
 *
 * `target` identifies what was drilled (a project id or 'platform');
 * intentionally left as free text rather than an FK, since a drill target
 * can outlive the row it once pointed at (project deleted, drill history
 * kept) — spec §12.2 does not require referential integrity here.
 */
export const restoreDrills = sqliteTable('restore_drills', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => randomHex(8)),
  /**
   * ЛЕГАСИ-метка (`'platform'` | serverId). Остаётся writeable и читается
   * только для строк старше миграции `0033`: у неё нет способа различить два
   * сервера с `is_local = 1` — оба пишут `'platform'`. Новые читатели ходят
   * через `serverId`+`instance` ниже.
   */
  target: text('target').notNull(),
  /**
   * §6.17, миграция `0033`: чей это дрилл и какого слоя — явно, а не выводом
   * из свободной строки. `null` у строк, где вывод был неоднозначен (метка
   * `'platform'` при двух локальных серверах): «неизвестно чей» честнее, чем
   * приписать первому попавшемуся.
   */
  serverId: text('server_id'),
  instance: text('instance', { enum: ['platform', 'sites'] }),
  runAt: text('run_at').notNull(),
  snapshotId: text('snapshot_id'),
  ok: integer('ok', { mode: 'boolean' }).notNull(),
  rtoSeconds: integer('rto_seconds'),
  /** Which drill stage failed, e.g. 'sha256_mismatch', 'row_count', 'freshness'. */
  stageFailed: text('stage_failed'),
  details: text('details'),
  createdAt: text('created_at')
    .notNull()
    .default(sql`(datetime('now'))`),
});
