import { and, desc, eq } from 'drizzle-orm';
import type { BackupAlert, BackupInstanceName } from '@fd/shared';
import { backupRuns, servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import { isServerBackupConfigured, serverBackupInstances } from './backup-provision.js';
// Владелец конвенции `restore_drills` — backup-drill.ts (он же её пишет), и
// запрос обязан быть ОДИН на обоих читателей: пока их было два, они разъезжались.
import { lastSuccessfulDrillAt } from './backup-drill.js';

/**
 * Backup-health evaluation (stage 6, task 1 — docs/superpowers/plans/
 * 2026-08-15-backups-stage6-verification.md, spec §12.3). Principle §2.3:
 * an alert on SILENCE outranks an alert on error — GitLab 2017, where the
 * error fired, the email sent, and the recipient's own DMARC ate it before
 * anyone read it. A threshold on elapsed time cannot catch a series that
 * never existed in the first place, so `metrics_absent` is a distinct alert
 * kind rather than a zero-data edge case of `backup_missing`.
 *
 * `evaluateBackupHealth` is pure and deterministic: `now` is a parameter,
 * never `Date.now()` inside this module. `aggregateBackupHealthInput` below
 * is the (impure, DB-reading) half that builds its input from
 * `backup_runs`/`restore_drills` — kept in this file because it is the only
 * caller of the shapes above, but it is NOT part of the pure contract and is
 * not exercised by backup-health.test.ts; see backups.ts's route test for
 * its coverage.
 */

/**
 * Единица наблюдения — СЛОЙ сервера, не сервер (аудит слоёв 2026-08-17).
 *
 * На хосте панели в `backup_runs` живут две независимые серии — platform и
 * sites. Пока этот вход был «на сервер», серии сливались, и все четыре
 * проверки ниже врали: `lastSuccessAt` брал успех ЛЮБОГО слоя (мёртвый sites
 * прятался за живым platform — deadman пингуется, UI зелёный, клиентские
 * данные не бэкапятся месяцами); `backup_shrank` сравнивал размер одного
 * слоя со средним по смеси (ложная тревога при мелком platform последним, и
 * тишина при реально усохшем sites); `metrics_absent` не мог заметить слой,
 * у которого серия так и не появилась. Это тот же класс, что BKP-F2/F12:
 * «один репозиторий» не значит «один пул».
 */
export interface BackupHealthServerInput {
  serverId: string;
  instance: BackupInstanceName;
  /** ISO timestamp of the last SUCCESSFUL backup run, or null if none ever succeeded. */
  lastSuccessAt: string | null;
  /** Size of the most recent run (successful or not), or null if unknown. */
  lastRunSizeBytes: number | null;
  /** Moving average size over the last 14 days of successful runs, or null with too little history. */
  avgSizeBytes14d: number | null;
  /** ISO timestamp of the last SUCCESSFUL restore drill, or null if none ever succeeded. */
  lastDrillSuccessAt: string | null;
  /** Whether this server has ANY `backup_runs` row at all — false means the metric series itself never appeared. */
  hasAnyRun: boolean;
}

export interface BackupHealthInput {
  now: Date;
  servers: BackupHealthServerInput[];
}

// The alert shape crossed the API boundary in stage 7 (the SPA renders it),
// so its definition moved to @fd/shared (types/backup.ts) — the API↔UI
// contract. Re-exported here so existing service/scheduler imports keep
// working unchanged.
export type { BackupAlert } from '@fd/shared';

/**
 * Thresholds — the single place to tune them (spec §12.3). Every comparison
 * below is STRICT (`>` / `<`): a value sitting exactly on the threshold is
 * healthy, not alerting. That makes a fixture built as e.g. `now - 26h`
 * read as "not yet late" rather than "late by exactly zero", which is the
 * more useful boundary for a scheduler that fires ON the hour, not after it.
 */
export const BACKUP_MISSING_HOURS = 26; // 24h cadence + margin for scheduler jitter
export const RESTORE_DRILL_STALE_DAYS = 14;
/** ratio < this = a >20% drop. Growth is never flagged — asymmetric on purpose (spec §12.3). */
export const BACKUP_SHRINK_RATIO = 0.8;

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

/**
 * `settings` key holding the SHA-256 hash of the health-check bearer token
 * (never the plaintext — same pattern as `projects.portalApiKeyHash`). A
 * single exported constant so the route that issues the token and the route
 * that checks it can't drift onto two different key strings.
 */
export const BACKUP_HEALTH_TOKEN_SETTING_KEY = 'backup_health_token_hash';

/**
 * Elapsed time between `now` and an ISO timestamp, in the given unit. A null
 * timestamp ("never succeeded") is measured from the Unix epoch instead of
 * returning `Infinity` — JSON.stringify silently turns Infinity into `null`,
 * which would make the API response lie about its own field being a number.
 * Measuring from the epoch keeps the value finite while still reading as
 * "arbitrarily stale", which is the correct answer for "never happened".
 */
/**
 * Возраст события в заданных единицах. `null` на входе — события НЕ БЫЛО, и
 * возвращается `null`: считать «сколько прошло» от начала эпохи нельзя, это
 * давало в тревоге 496480 часов вместо честного «ни одного успешного
 * прогона» (живая проверка оповещений 2026-08-21). Порог сравнивают через
 * `overThreshold`, где отсутствие события — всегда превышение.
 */
function elapsedSince(now: Date, iso: string | null, msPerUnit: number): number | null {
  if (iso === null) return null;
  return (now.getTime() - new Date(iso).getTime()) / msPerUnit;
}

/** `null` (события не было) — это превышение любого порога, а не «здоров». */
function overThreshold(elapsed: number | null, threshold: number): boolean {
  return elapsed === null || elapsed > threshold;
}

export function evaluateBackupHealth(input: BackupHealthInput): BackupAlert[] {
  const alerts: BackupAlert[] = [];

  for (const server of input.servers) {
    const { serverId, instance } = server;

    if (!server.hasAnyRun) {
      // The series never appeared at all: this is the ONE alert for this
      // server, deliberately exclusive of every other check below. Once we
      // know nothing whatsoever about the server's backup activity, a
      // second alert (e.g. restore_drill_stale, which would trivially also
      // be true — there is no drill data either) adds no new information
      // and is exactly the alert-fatigue noise spec §2.3 warns against: one
      // root cause, one signal.
      alerts.push({ kind: 'metrics_absent', serverId, instance });
      continue;
    }

    // hasAnyRun is true but lastSuccessAt can still be null (every run so
    // far failed) — самый частый живой случай «провижининг прошёл, бэкапы не
    // поехали». Тревога обязана прозвучать (overThreshold трактует null как
    // превышение), но БЕЗ придуманного возраста: в алерт уезжает null, и
    // текст читается «ни одного успешного прогона».
    const hoursSince = elapsedSince(input.now, server.lastSuccessAt, MS_PER_HOUR);
    if (overThreshold(hoursSince, BACKUP_MISSING_HOURS)) {
      alerts.push({ kind: 'backup_missing', serverId, instance, hoursSince });
    }

    // Independent of the above: a drill can be stale whether or not the
    // regular backup series itself is healthy.
    const daysSince = elapsedSince(input.now, server.lastDrillSuccessAt, MS_PER_DAY);
    if (overThreshold(daysSince, RESTORE_DRILL_STALE_DAYS)) {
      alerts.push({ kind: 'restore_drill_stale', serverId, instance, daysSince });
    }

    if (
      server.lastRunSizeBytes !== null &&
      server.avgSizeBytes14d !== null &&
      server.avgSizeBytes14d > 0
    ) {
      const ratio = server.lastRunSizeBytes / server.avgSizeBytes14d;
      // One-sided: a backup that GREW never alerts, only one that shrank by
      // more than 20% (spec §12.3's asymmetric threshold — growth is common
      // and benign, shrinkage is almost always breakage).
      if (ratio < BACKUP_SHRINK_RATIO) {
        alerts.push({ kind: 'backup_shrank', serverId, instance, ratio });
      }
    }
  }

  return alerts;
}

/**
 * Builds `evaluateBackupHealth`'s input from `backup_runs` / `restore_drills`.
 * Only servers with backup CONFIGURED are considered: an unconfigured server
 * was never promised a backup, so it must not read as "missing" — that would
 * be alert fatigue, not a real problem.
 *
 * Restore-drill target convention: `restore_drills.target` is free text (a
 * project id or the literal 'platform' — packages/db/src/schema/
 * restore-drills.ts). Stage 6 task 2 (the drill RUNNER) has not been built
 * yet at the time this was written, so the mapping below is the convention
 * IT must follow, not an established fact about the data: `target =
 * 'platform'` for a local (platform-scope) server, `target = serverId` for a
 * remote (sites-scope) server, matching how `backup_runs.instance` already
 * distinguishes the two scopes. If task 2 lands a different convention (e.g.
 * per-project targets for sites-scope drills), this lookup must move with it.
 */
export function aggregateBackupHealthInput(db: DbClient, now: Date): BackupHealthInput {
  const allServers = db.select({ id: servers.id, isLocal: servers.isLocal }).from(servers).all();
  const configuredServers = allServers.filter((s) => isServerBackupConfigured(db, s.id));

  // По ОДНОМУ входу на каждый ожидаемый слой сервера, не на сервер (см. док
  // BackupHealthServerInput): серии platform и sites независимы, и здоровье
  // одной не должно прятать смерть другой.
  const result: BackupHealthServerInput[] = configuredServers.flatMap((server) =>
    serverBackupInstances({ isLocal: server.isLocal }).map((instance) => {
      // Newest first, so index 0 is "the last run" and okRuns[0] is "the last success".
      const runs = db
        .select({
          startedAt: backupRuns.startedAt,
          finishedAt: backupRuns.finishedAt,
          ok: backupRuns.ok,
          bytesAdded: backupRuns.bytesAdded,
        })
        .from(backupRuns)
        .where(and(eq(backupRuns.serverId, server.id), eq(backupRuns.instance, instance)))
        .orderBy(desc(backupRuns.startedAt))
        .all();

      const hasAnyRun = runs.length > 0;
      const lastRunSizeBytes = runs[0]?.bytesAdded ?? null;

      const okRuns = runs.filter((r) => r.ok);
      const lastSuccess = okRuns[0] ?? null;
      const lastSuccessAt = lastSuccess ? (lastSuccess.finishedAt ?? lastSuccess.startedAt) : null;

      // Average over successful runs in the last 14 days, EXCLUDING the most
      // recent success itself: comparing a run's size to an average that
      // already contains it would dampen a real shrink. Внутри слоя: среднее
      // по смеси platform+sites глушило реальное усыхание sites и давало
      // ложную тревогу, когда последним прогоном оказывался мелкий platform.
      const windowStart = now.getTime() - 14 * MS_PER_DAY;
      const historical = okRuns
        .slice(1)
        .filter((r) => r.bytesAdded !== null && new Date(r.startedAt).getTime() >= windowStart);
      const avgSizeBytes14d = historical.length
        ? historical.reduce((sum, r) => sum + (r.bytesAdded ?? 0), 0) / historical.length
        : null;

      // Пара (сервер, слой) ищет СВОЙ последний drill: слой, который ни разу
      // не восстанавливали, обязан честно читаться как «не подтверждён», а не
      // прикрываться drill'ом соседнего слоя (ROADMAP §6.16) — и, с §6.17, не
      // прикрываться drill'ом ДРУГОГО локального сервера: до миграции 0033
      // оба писали одну метку 'platform'. Запрос — общий с
      // `listDrillCandidates`: пока их было два, они и разъезжались.
      const lastDrillAt = lastSuccessfulDrillAt(db, server.id, instance);

      return {
        serverId: server.id,
        instance,
        lastSuccessAt,
        lastRunSizeBytes,
        avgSizeBytes14d,
        lastDrillSuccessAt: lastDrillAt,
        hasAnyRun,
      };
    }),
  );

  return { now, servers: result };
}
