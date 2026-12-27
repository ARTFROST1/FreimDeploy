/**
 * API-facing types for the backup orchestration surface (stage 4, task 5 —
 * docs/superpowers/plans/2026-08-15-backups-stage4-orchestration.md). These
 * mirror `backup_runs` (packages/db/src/schema/backup-runs.ts) but are a
 * deliberate subset: `manifestJson` (the full platform-snapshot manifest,
 * spec §10) is never sent over the API — it can be large and stage 7's list/
 * status UI never needs it — so it is intentionally NOT part of `BackupRun`
 * here. Keep this file in lockstep with the schema by hand (packages/db has
 * no codegen for `packages/shared` — see docs/map/db.md invariant 4).
 */
import type { RestoreStage } from '../constants/restore-stages.js';

/** One row from `backup_runs`, as returned by the API (no `manifestJson`). */
export interface BackupRun {
  id: string;
  serverId: string;
  projectId: string | null;
  scope: 'platform' | 'sites';
  instance: string;
  startedAt: string;
  finishedAt: string | null;
  ok: boolean;
  exitCode: number | null;
  snapshotId: string | null;
  bytesAdded: number | null;
  filesNew: number | null;
  filesChanged: number | null;
  error: string | null;
  /** True for a run triggered by a predeploy snapshot (stage-4 task 4). */
  predeploy: boolean;
  createdAt: string;
}

/**
 * Stage 7, task 2 (docs/superpowers/plans/2026-08-16-backups-stage7-ui.md):
 * the health/restore-status shapes below crossed the API boundary when the
 * SPA grew a health card, so their home is here — the API↔UI contract —
 * rather than server/src. The server sides (backup-health.ts,
 * lib/restore-report.ts) import these and re-export for their own callers.
 */

/** One alert from `evaluateBackupHealth` (spec §12.3, thresholds live server-side). */
/**
 * Слой, о котором говорит алерт. Обязателен: репозиторий один на сервер, но
 * СЕРИИ бэкапов две (platform и sites), и здоровье у них независимое. Пока
 * health агрегировал по серверу без слоя, действовал сценарий-воскрешение
 * BKP-F2: слой sites мёртв месяцами, а зелёный platform держит lastSuccess
 * свежим — deadman пингуется, «Все бэкапы здоровы» (аудит слоёв 2026-08-17).
 */
export type BackupAlert =
  | {
      kind: 'backup_missing';
      serverId: string;
      instance: BackupInstanceName;
      /**
       * Часов с последнего УСПЕШНОГО прогона; `null` — успеха не было ни
       * разу. Раньше поле было `number` и в этом случае считалось от начала
       * эпохи: владелец получал «бэкап не приходил 496480 ч» (56 лет) —
       * тревога, которой не верят. Живая проверка оповещений 2026-08-21.
       */
      hoursSince: number | null;
    }
  | { kind: 'metrics_absent'; serverId: string; instance: BackupInstanceName }
  | {
      kind: 'restore_drill_stale';
      serverId: string;
      instance: BackupInstanceName;
      /** Дней с последней успешной проверки; `null` — её не было ни разу. */
      daysSince: number | null;
    }
  | { kind: 'backup_shrank'; serverId: string; instance: BackupInstanceName; ratio: number };

export type BackupInstanceName = 'platform' | 'sites';

/**
 * GET /api/backups/health/summary response (and, unwrapped, what the
 * external-watchdog GET /api/backups/health returns).
 */
export interface BackupHealthSummary {
  ok: boolean;
  alerts: BackupAlert[];
  generatedAt: string;
}

/** A rolled-back panel restore, as recorded by `recordRestoreFailure`. */
export interface RestoreFailure {
  at: string;
  key: string;
  reason: string;
}

/**
 * Stage 7b (docs/superpowers/plans/2026-08-16-backups-stage7b-restore.md):
 * granular restore contract — snapshot listing, dry-run plan, run history.
 */

/** One restic snapshot of a server's repository, as listed by the panel. */
export interface SnapshotInfo {
  id: string;
  shortId: string;
  /** ISO timestamp the snapshot was taken at (restic's `time`). */
  time: string;
  /** True when the panel's backup_runs row for this snapshot was predeploy. */
  predeploy: boolean;
  /**
   * Слой, к которому относится снимок — из тега `instance:` (репозиторий один
   * на сервер, слоёв два). `null` — снимок без тега, опознать нельзя.
   *
   * Без этого поля список снимков в интерфейсе врал (BKP-F14): он предлагал
   * снимки платформы для восстановления ДАННЫХ ПРОЕКТА, которых там нет по
   * определению, а слой приходилось угадывать по короткому id.
   */
  instance: 'platform' | 'sites' | null;
}

/** What a restore WOULD do — computed from the snapshot listing, no data moved. */
export interface RestoreDryRunPlan {
  files: number;
  bytes: number;
  created: number;
  overwritten: number;
  /** Up to 10 example relative paths for the UI summary. */
  examples: string[];
  /**
   * §6.17: env-файлы, попадающие под восстановление, — до 10 примеров.
   *
   * Восстановление ЦЕЛОГО `shared/` тихо откатывает `shared/env/*.env`, а
   * секреты в снимке старые: сайт после «успешного» восстановления пойдёт в
   * базу или во внешний API с ротированным паролем. Плоский список первых
   * десяти путей эту цену не показывал — env-файл терялся среди картинок, а
   * при десятке файлов до него просто не доходила очередь.
   */
  envFiles: string[];
  /** Сколько env-файлов ВСЕГО (примеров в `envFiles` не больше десяти). */
  envFileCount: number;
  /**
   * §6.17: `overwritten` — ОЦЕНКА СНИЗУ, а не факт.
   *
   * Список «что уже лежит на цели» панель получает у читающего глагола
   * `fd-restore-apply --list-existing` (root, видит всё). Если хелпер на хосте
   * старше этого глагола или sudo отказал, панель откатывается на
   * непривилегированный `find` — а он не входит внутрь каталогов проекта на
   * хосте самой панели, и невидимый файл попадает в «создано». Тогда флаг
   * взводится, и интерфейс обязан сказать «перезаписано не меньше N», а не
   * «перезаписано N».
   */
  overwrittenIsLowerBound: boolean;
  /**
   * §6.17: симлинки, попавшие под восстановление, — до 10 примеров.
   *
   * Не украшение и не статистика: `fd-restore-apply` ОТКАЗЫВАЕТ на всём
   * дереве, найдя в нём хоть одну ссылку (копировать её от root'а значит
   * потом по ней пойти). План раньше их просто не показывал — фильтровал
   * всё, что не `file`, — то есть обещал успех ровно там, где восстановление
   * откажется, и причину владелец узнавал из провалившегося прогона.
   */
  symlinks: string[];
  /** Сколько симлинков ВСЕГО (примеров в `symlinks` не больше десяти). */
  symlinkCount: number;
}

/** One row from `restore_runs` (packages/db/src/schema/restore-runs.ts). */
export interface RestoreRun {
  id: string;
  serverId: string;
  targetServerId: string;
  projectSlug: string;
  subpath: string | null;
  snapshotId: string;
  startedAt: string;
  finishedAt: string | null;
  ok: boolean;
  stageFailed: string | null;
  details: string | null;
  filesRestored: number | null;
  bytesRestored: number | null;
  /**
   * Сколько файлов хелпер СОЗДАЛ и сколько ПЕРЕЗАПИСАЛ (§6.17). `null` —
   * прогон старше миграции `0032`. Пара нужна, чтобы сверить план dry-run'а с
   * фактом: план считает `existing` непривилегированным `find` и системно
   * недооценивает «перезаписано».
   */
  filesCreated: number | null;
  filesOverwritten: number | null;
  createdAt: string;
}

/**
 * Проекция строки `jobs` для наблюдения за бэкапами/восстановлениями из UI
 * (GET /api/backups/jobs/active и /jobs/:id). Появилась потому, что и
 * backup_runs, и restore_runs пишутся одной вставкой В КОНЦЕ прогона —
 * пока джоба живёт, поллить больше нечего (запрос владельца после BKP-16:
 * «после „поставлено в очередь“ в панели не видно вообще ничего»).
 */
export interface BackupJobView {
  id: string;
  type: 'backup' | 'restore';
  status: 'queued' | 'running' | 'success' | 'failed' | 'cancelled';
  serverId: string | null;
  /** Слой — только у type='backup'. */
  instance: BackupInstanceName | null;
  /** Только у type='restore'. */
  projectSlug: string | null;
  snapshotId: string | null;
  subpath: string | null;
  /**
   * Текущая стадия работающего восстановления (in-memory, см.
   * getActiveRestoreStage) — null для queued/терминальных и для бэкапов:
   * у агента бэкапа стадий снаружи не видно.
   */
  stage: RestoreStage | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** Status of one backup instance ('platform' or 'sites') on one server. */
export interface BackupInstanceStatus {
  instance: string;
  /** Most recent run regardless of outcome, or null if the instance has never run. */
  lastRun: BackupRun | null;
  /** Most recent SUCCESSFUL run, or null if it has never succeeded. */
  lastSuccess: BackupRun | null;
  /** Age of `lastSuccess` in seconds (now - finishedAt/startedAt), or null with no success yet. */
  ageSeconds: number | null;
}

/** GET /api/backups/servers/:id/status response. */
export interface BackupServerStatus {
  serverId: string;
  /** Whether provisionBackupAgent has ever been run for this server (backup-provision.ts). */
  configured: boolean;
  instances: BackupInstanceStatus[];
}

/**
 * §6.22 п.1: чек-лист бакета — то, что бакет ответил САМ, а не то, что
 * записано в runbook'е. Панель эти настройки не включает (решение и его
 * причины — в `server/src/services/backup-bucket-checks.ts`), но обязана
 * уметь сказать, включены ли они.
 */
export interface BucketCheck {
  key: 'versioning' | 'object_lock';
  /** `unknown` — не смогли спросить; это НЕ то же самое, что «выключено». */
  state: 'on' | 'off' | 'unknown';
  detail: string | null;
}

export interface BucketChecksResult {
  bucket: string;
  checks: BucketCheck[];
}
