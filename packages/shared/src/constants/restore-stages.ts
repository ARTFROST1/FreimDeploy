/**
 * Стадии гранулярного восстановления — в порядке исполнения runRestoreOnce
 * (server/src/services/backup-restore.ts). Имена совпадают со значениями
 * `restore_runs.stage_failed` той же стадии, чтобы прогресс и посмертный
 * разбор говорили на одном языке. Контракт сервер↔UI, как DEPLOY_STEPS:
 * сервер публикует текущую стадию в GET /api/backups/jobs/*, UI рисует
 * ленту по этому порядку (ui/src/lib/backup-progress.ts).
 */
export const RESTORE_STAGES = [
  'restic_restore',
  'overlay',
  'sqlite_validate',
  'transport',
  /**
   * §6.10: внеочередной снимок ЖИВЫХ данных прямо перед их перезаписью.
   * Стоит последней перед `apply` намеренно — чтобы захватить состояние,
   * которое `apply` и заменит, и чтобы не тратиться на снимок, если
   * восстановление всё равно не дойдёт до записи.
   */
  'pre_restore_snapshot',
  'apply',
] as const;

export type RestoreStage = (typeof RESTORE_STAGES)[number];
