import { createDb, type DbClient } from '@fd/db';
import type { RestoreFailure } from '@fd/shared';
import { deleteSetting, getSetting, setSetting } from '../services/settings-service.js';

/**
 * A restore that rolls back is invisible to whoever asked for it.
 *
 * The route answers "Server will restart" and the UI says "Восстановление
 * запущено". If the next boot then rolls back, the panel returns with the OLD
 * data and there is no channel at all that says why — only journald, which
 * nobody reads before concluding the button did nothing. The full status model
 * is stage 4; the minimum is that the fact lands in the panel's own state, so
 * the interface can grow a place to show it later.
 */

/** Written by the restore route, read by the boot that follows it. */
export const PENDING_RESTORE_KEY = 'restore_pending_key';

/** JSON: when the rollback happened, which snapshot, and why. */
export const LAST_RESTORE_FAILURE_KEY = 'last_restore_failure';

// Definition moved to @fd/shared (types/backup.ts) when stage 7's
// GET /restore/status started returning it to the SPA; re-exported so the
// existing imports of this module keep working.
export type { RestoreFailure } from '@fd/shared';

/**
 * Record a rolled-back restore in the database that just came back.
 *
 * Called AFTER `rollbackRestore`, so `dbPath` is once again the database that
 * was displaced — which is also the one the route wrote PENDING_RESTORE_KEY
 * into before asking for the restart. That is the only reason the snapshot key
 * is still knowable here: the restored database that knew nothing about it has
 * just been moved aside.
 *
 * Never throws. It runs on a path that is already failing and is one line
 * before `process.exit(1)`; turning a bad boot into a worse one over a log
 * entry would be the wrong trade.
 */
export function recordRestoreFailure(dbPath: string, reason: string): RestoreFailure | null {
  try {
    const { db, sqlite } = createDb(dbPath);
    try {
      const failure: RestoreFailure = {
        at: new Date().toISOString(),
        key: getSetting(db, PENDING_RESTORE_KEY) ?? 'unknown',
        reason,
      };
      setSetting(db, LAST_RESTORE_FAILURE_KEY, JSON.stringify(failure));
      // Ключ отработал — снимаем его ЗДЕСЬ, в единственной точке, которая его
      // читает (§6.5). Оставленный, он переживает свой смысл: маршрут пишет
      // его best-effort (`setSetting` там в try/catch и на провале только
      // логирует), поэтому следующий откат, у которого записи не случилось,
      // отчитался бы СТАРЫМ снимком — то есть уверенно назвал бы не тот.
      deleteSetting(db, PENDING_RESTORE_KEY);
      return failure;
    } finally {
      sqlite.close();
    }
  } catch (err) {
    console.error('[restore] could not record the failed restore in settings:', err);
    return null;
  }
}

/**
 * Снять `restore_pending_key` с УСПЕШНОГО пути (§6.5).
 *
 * После удачной подмены живая база — это ВОССТАНОВЛЕННЫЙ снимок, и ключ,
 * который в нём лежит, пришёл не из этого восстановления, а из того, что
 * делали ДО того, как снимок сняли. Дальше он врёт молча: `recordRestoreFailure`
 * читает именно его, и провал миграций через месяц — по совершенно другой
 * причине — отчитался бы чужим, давно неактуальным id снимка.
 *
 * Никогда не бросает: это уборка на пути, который уже удался, и ронять из-за
 * неё загрузившуюся панель было бы обменом наоборот.
 */
export function clearPendingRestoreKey(db: DbClient): void {
  try {
    deleteSetting(db, PENDING_RESTORE_KEY);
  } catch (err) {
    console.warn('[restore] could not clear the pending restore key:', err);
  }
}
