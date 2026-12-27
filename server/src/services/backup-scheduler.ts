import { and, desc, eq, inArray, lt } from 'drizzle-orm';
import { servers, jobs, deployments, deploymentLogs, backupRuns } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Job } from '@fd/shared';
import { enqueueBackup, harvestAgentReports } from './backup-orchestrator.js';
import { makePrivateKeyResolver } from './ssh-key-service.js';
import {
  isServerBackupConfigured,
  serverBackupInstances,
  primaryBackupInstance,
  type BackupInstance,
} from './backup-provision.js';
import { runPrune } from './backup-prune.js';
import { listDrillCandidates, selectDrillTarget, runDrill, runCheck } from './backup-drill.js';
import { evaluateBackupHealth, aggregateBackupHealthInput } from './backup-health.js';
import {
  pingDeadman,
  sendAlertWebhook,
  DEADMAN_URL_SETTING_KEY,
  ALERT_WEBHOOK_URL_SETTING_KEY,
  type NotifyDeps,
  type AlertDedupState,
} from './backup-notify.js';
import { getDecryptedSetting } from './settings-service.js';
import type { Executor } from '../lib/executor/types.js';
import { pruneAuditLog } from './audit-service.js';
import { pruneOldTrafficStats, TRAFFIC_STATS_RETENTION_DAYS } from './traffic-service.js';

/**
 * Stage 4, task 3 (docs/superpowers/plans/2026-08-15-backups-stage4-orchestration.md):
 * the daily heartbeat that turns "an agent is provisioned" into "an agent
 * actually runs". Mirrors backup-service.ts's scheduleAutoBackup and
 * s3-backup-service.ts's scheduleS3Backup — startup run through a short
 * delay + a 24h interval, both `unref`'d, idempotent — the SAME lesson those
 * two carry scars from: a bare `setInterval(24h)` never fires on a host that
 * gets restarted at least daily (every release restarts the panel), so the
 * first real backup would never happen.
 *
 * This scheduler itself never touches SSH or restic — it only enqueues
 * `jobs` rows; the worker (worker-bootstrap.ts) claims and runs them. That
 * split is what makes a crashed control plane harmless: the job survives in
 * the DB, not in this timer's closure.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * After scheduleAutoBackup's 60s and scheduleS3Backup's 90s (backup-service.ts,
 * s3-backup-service.ts) — staggered so a freshly booted host doesn't run all
 * three snapshot-shaped startup jobs in the same instant.
 */
const INITIAL_SCHEDULE_DELAY_MS = 120_000;

/**
 * Свежее этого окна панель слой НЕ бэкапит сама (BKP-F22): боевой путь —
 * ночной systemd-таймер агента (02:30 UTC + разброс), суточный тик панели —
 * страховка на случай, когда таймер молчит. До этого окна оба пути работали
 * всегда: каждый день два полных прогона на слой плюс лишняя пара после
 * КАЖДОГО рестарта панели (стартовый тик) — в день с тремя релизами хост
 * бэкапился восемь раз. Лишние снимки — не только операции Cloud.ru (лимит
 * на тенант), но и топливо BKP-F20: внутридневная толпа снимков усиливает
 * схлопывание GFS.
 *
 * 20 часов < суточного шага таймера, поэтому исправный таймер глушит
 * панельный тик всегда; таймер, пропустивший ночь, оставляет слой старше
 * окна — и панель добэкапит его своим ближайшим тиком (стартовым или
 * суточным). Смотрит только на успешные прогоны: слой, у которого таймер
 * ходит, но падает, панель обязана перебэкапить сама.
 */
export const RECENT_BACKUP_WINDOW_MS = 20 * 60 * 60 * 1000;

/**
 * Жатва отчётов агента — каждый час (плюс перед каждым бэкап-тиком, см.
 * scheduleBackups): ночной прогон таймера должен появиться в истории и в
 * `backup-health` в течение часа, а не «после следующего рестарта панели».
 */
const HARVEST_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Debt from stage 1 (spec §14 №9): `deployment_logs` is append-only with no
 * retention, so it grows forever. 90 days is generous for "why did last
 * month's deploy fail" while still bounding growth — matches the S3 backup
 * retention window (s3-backup-service.ts's RETENTION, 30 daily objects ≈ a
 * month) in spirit, just longer because logs are cheap text, not encrypted
 * snapshots.
 */
export const DEPLOYMENT_LOG_RETENTION_DAYS = 90;

/**
 * One scheduling pass: queue a backup for every server whose agent has been
 * configured (skipping the rest — no error, no job, just nothing to do yet),
 * plus one `cleanup` job. Both enqueue calls already coalesce their own
 * duplicates (enqueueBackup, enqueueCleanup below), so calling this more
 * than once a day (e.g. a manual trigger) is safe.
 *
 * Never throws: this runs off a bare setTimeout/setInterval callback (see
 * scheduleBackups), and an escaping exception there is an uncaught
 * exception that takes the whole panel down — backups must never have that
 * much power (spec principle 4, mirrored by every scheduler in this file's
 * siblings).
 */
export function runBackupScheduleTick(db: DbClient, now: number = Date.now()): void {
  try {
    const allServers = db.select().from(servers).all();
    for (const server of allServers) {
      if (!isServerBackupConfigured(db, server.id)) continue;
      // One job per instance the server runs (BKP-F2): on the panel's own
      // host that is BOTH platform and sites. The queue serializes them by
      // serverId anyway, so they run back-to-back rather than at once.
      for (const instance of serverBackupInstances(server)) {
        // Слой со свежим успешным прогоном пропускается: боевой бэкап делает
        // ночной таймер агента, а его прогоны панель теперь видит через
        // жатву отчётов (BKP-F22, RECENT_BACKUP_WINDOW_MS). Жатва идёт
        // ПЕРЕД этим тиком (scheduleBackups) — иначе ночной прогон ещё не
        // был бы записан и тик продублировал бы его. Predeploy-снимки тоже
        // считаются: это полноценный свежий бэкап слоя sites.
        const lastOk = db
          .select({ startedAt: backupRuns.startedAt })
          .from(backupRuns)
          .where(
            and(
              eq(backupRuns.serverId, server.id),
              eq(backupRuns.instance, instance),
              eq(backupRuns.ok, true),
            ),
          )
          .orderBy(desc(backupRuns.startedAt))
          .limit(1)
          .get();
        if (lastOk && now - Date.parse(lastOk.startedAt) < RECENT_BACKUP_WINDOW_MS) {
          console.log(
            `[backup-scheduler] ${server.id}/${instance}: пропуск — успешный прогон от ${lastOk.startedAt} свежее ${RECENT_BACKUP_WINDOW_MS / 3_600_000} ч`,
          );
          continue;
        }
        enqueueBackup(db, { serverId: server.id, instance });
      }
    }
  } catch (err) {
    console.error('[backup-scheduler] failed to queue backups:', err);
  }

  try {
    enqueueCleanup(db);
  } catch (err) {
    console.error('[backup-scheduler] failed to queue cleanup:', err);
  }
}

/**
 * Queues a `cleanup` job, coalescing: a cleanup job has no `serverId` (it is
 * not per-server), so job-queue.ts's own per-server exclusivity does not
 * shield it the way it shields backup/deploy — without this check, calling
 * the tick twice before the previous cleanup finishes would queue two.
 */
export function enqueueCleanup(db: DbClient): void {
  const existing = db
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, 'cleanup'), inArray(jobs.status, ['queued', 'running'])))
    .all();
  if (existing.length > 0) return;

  db.insert(jobs).values({ type: 'cleanup', payload: '{}', status: 'queued' }).run();
}

export interface CleanupJobDeps {
  db: DbClient;
}

/**
 * Handler for a `cleanup`-type job (registered in worker-bootstrap.ts,
 * reserved in the `jobs.type` enum since before this stage but never
 * implemented until now). Currently prunes `deployment_logs` only; a future
 * cleanup concern (e.g. stage-5 `backup_runs`/snapshot retention) can grow
 * this same handler instead of adding a new job type.
 */
export async function runCleanupJob(deps: CleanupJobDeps, _job: Job): Promise<void> {
  const removed = pruneOldDeploymentLogs(deps.db);
  console.log(
    `[cleanup] pruned ${removed} deployment_logs row(s) older than ${DEPLOYMENT_LOG_RETENTION_DAYS} days`,
  );
  // Audit trail retention (task П4): 90 days, swept here rather than on a timer
  // of its own — one daily job that owns every retention window is easier to
  // reason about than three that each own one.
  const auditRemoved = pruneAuditLog(deps.db);
  console.log(`[cleanup] pruned ${auditRemoved} audit_log row(s) older than 90 days`);
  // Traffic-stats retention (task П5 review fix-wave 1, F-14): same reasoning
  // as the two retention sweeps above — one daily job, not a fourth timer.
  const trafficRemoved = pruneOldTrafficStats(deps.db);
  console.log(
    `[cleanup] pruned ${trafficRemoved} traffic_stats row(s) older than ${TRAFFIC_STATS_RETENTION_DAYS} days`,
  );
}

/**
 * Deletes `deployment_logs` rows whose deployment is older than the
 * retention window. `deployment_logs` itself carries no timestamp (it is
 * (deployment_id, seq, chunk) only — deployment-logs.ts), so age is read off
 * the owning `deployments.created_at`. Returns the number of log rows
 * removed.
 */
export function pruneOldDeploymentLogs(db: DbClient, now: number = Date.now()): number {
  const cutoff = new Date(now - DEPLOYMENT_LOG_RETENTION_DAYS * DAY_MS).toISOString();
  const old = db
    .select({ id: deployments.id })
    .from(deployments)
    .where(lt(deployments.createdAt, cutoff))
    .all();
  if (old.length === 0) return 0;

  const ids = old.map((d) => d.id);
  return db.delete(deploymentLogs).where(inArray(deploymentLogs.deploymentId, ids)).run().changes;
}

let timer: ReturnType<typeof setInterval> | null = null;
let initialTimer: ReturnType<typeof setTimeout> | null = null;
let harvestTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Промис последнего запущенного бэкап-тика. Тик стал асинхронным (жатва
 * ходит по SSH до принятия решений), поэтому «таймер сработал» и «джобы
 * поставлены» — разные моменты; тесты (и возможный graceful shutdown)
 * ждут завершения через backupTickSettled(). Никогда не reject'ится — обе
 * половины тика ловят свои ошибки сами.
 */
let tickInFlight: Promise<void> = Promise.resolve();

export function backupTickSettled(): Promise<void> {
  return tickInFlight;
}

/** Daily backup + cleanup scheduling. Safe no-op for servers with no configured agent. */
export function scheduleBackups(db: DbClient): void {
  if (timer) return;

  const resolvePrivateKey = makePrivateKeyResolver(db);

  const run = (label: string) => {
    // Асинхронно из-за жатвы (SSH), но по-прежнему без единого пути наружу:
    // и жатва, и тик ловят всё сами, а этот двойной catch — от синхронного
    // db.select() (closed handle, SQLITE_CORRUPT), который иначе вылетел бы
    // прямо из таймер-колбэка — the same failure mode backup-service.ts and
    // s3-backup-service.ts both guard against.
    tickInFlight = (async () => {
      // Жатва СТРОГО до тика (BKP-F22): пропуск «свежий успех уже есть»
      // принимает решение по backup_runs, и ночной прогон таймера обязан
      // быть вписан туда раньше, чем тик решит бэкапить сам.
      try {
        await harvestAgentReports({ db, resolvePrivateKey });
      } catch (err) {
        console.error(`[backup-harvest] ${label} FAILED:`, err);
      }
      try {
        runBackupScheduleTick(db);
      } catch (err) {
        console.error(`[backup-scheduler] ${label} FAILED:`, err);
      }
    })();
  };

  initialTimer = setTimeout(() => run('Startup tick'), INITIAL_SCHEDULE_DELAY_MS);
  initialTimer.unref();

  timer = setInterval(() => run('Daily tick'), DAY_MS);
  timer.unref();

  // Почасовая жатва между тиками: ночной прогон должен появиться в истории
  // и в health в течение часа, независимо от рестартов панели.
  harvestTimer = setInterval(() => {
    harvestAgentReports({ db, resolvePrivateKey }).catch((err) =>
      console.error('[backup-harvest] Hourly tick FAILED:', err),
    );
  }, HARVEST_INTERVAL_MS);
  harvestTimer.unref();
}

/** Test hook: clears all timers so a suite does not leak them between cases. */
export function stopBackupScheduler(): void {
  if (timer) clearInterval(timer);
  if (initialTimer) clearTimeout(initialTimer);
  if (harvestTimer) clearInterval(harvestTimer);
  timer = null;
  initialTimer = null;
  harvestTimer = null;
}

/**
 * Stage 5, task 3 (docs/superpowers/plans/2026-08-15-backups-stage5-retention.md):
 * the weekly heartbeat for `runPrune` (backup-prune.ts).
 *
 * WINDOW: spec §7 requires `forget --prune` to run in a maintenance window
 * that does not collide with the nightly backup (both take an exclusive
 * repository lock; `forget --prune` additionally rewrites pack files, so a
 * collision is not just a retry — it is real lock contention on top of a
 * running backup). The nightly backup's OWN window is defined by
 * `scripts/fd-backup@.timer`'s `OnCalendar=*-*-* 02:30:00` with
 * `RandomizedDelaySec=1800` (start between 02:30–03:00 UTC) and the agent
 * unit's `RuntimeMaxSec=3600` (finishes by 04:00 UTC at the absolute latest).
 * Prune's window (below) is Sunday 04:30 UTC — a different DAY (weekly vs
 * nightly) and specifically 30 minutes clear of backup's worst case. This is
 * a reduction in collision *frequency*, not a guarantee of zero collisions —
 * a manual on-demand backup (POST /servers/:id/run) or a manual on-demand
 * prune (POST /servers/:id/prune) can still land inside the other's window;
 * `runPrune`'s `--retry-lock=10m` (backup-prune.ts) and its policy of never
 * treating a lock/exit failure as fatal are what actually make an occasional
 * collision harmless rather than the schedule alone.
 */
export const PRUNE_WINDOW_DAY_OF_WEEK = 0; // Sunday (Date#getUTCDay())
export const PRUNE_WINDOW_HOUR_UTC = 4;
export const PRUNE_WINDOW_MINUTE_UTC = 30;

/**
 * Milliseconds from `now` until the next occurrence of the weekly prune
 * window (UTC day-of-week/hour/minute). Pure and deterministic — `now` is
 * always caller-supplied, never `Date.now()` internally — so it is safe to
 * unit test with synthetic timestamps, the same discipline backup-retention.ts's
 * `planForget` follows.
 *
 * "Next occurrence" is strictly in the future: a `now` that lands EXACTLY on
 * the window (down to the second) rolls to next week rather than firing
 * again immediately — mirrors `planForget`'s own strictly-after boundary
 * choice for `--keep-within` (backup-retention.ts), and avoids a
 * theoretically-possible double-fire if this is ever called twice with the
 * same instant.
 */
export function msUntilNextPruneWindow(
  now: Date,
  dayOfWeek: number = PRUNE_WINDOW_DAY_OF_WEEK,
  hourUtc: number = PRUNE_WINDOW_HOUR_UTC,
  minuteUtc: number = PRUNE_WINDOW_MINUTE_UTC,
): number {
  const target = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hourUtc, minuteUtc, 0, 0),
  );
  const daysUntil = (dayOfWeek - target.getUTCDay() + 7) % 7;
  target.setUTCDate(target.getUTCDate() + daysUntil);
  if (target.getTime() <= now.getTime()) {
    target.setUTCDate(target.getUTCDate() + 7);
  }
  return target.getTime() - now.getTime();
}

const WEEK_MS = 7 * DAY_MS;
/** Staggered after scheduleAutoBackup(60s)/scheduleS3Backup(90s)/scheduleBackups(120s). */
const INITIAL_PRUNE_DELAY_MS = 150_000;

/**
 * One weekly pass: `runPrune` for every server whose agent is configured
 * (mirrors `runBackupScheduleTick`'s own "configured = has a repo password"
 * check — `runPrune` itself handles a server missing its S3 creds
 * gracefully, see backup-prune.ts). Each server is isolated: one server's
 * prune throwing or returning a failure never stops the rest from being
 * attempted, and this function itself never throws — same reasoning as
 * `runBackupScheduleTick`, called off a bare timer callback where an escaping
 * exception is an uncaught exception that takes the whole panel down.
 */
export async function runPruneScheduleTick(
  db: DbClient,
  // Injectable only for tests: production always uses runPrune's own default
  // (a real LocalExecutor against the panel's own vendored restic binary).
  opts: { executor?: Executor } = {},
): Promise<void> {
  const allServers = (() => {
    try {
      return db.select().from(servers).all();
    } catch (err) {
      console.error('[backup-prune-scheduler] failed to read servers:', err);
      return [];
    }
  })();

  for (const server of allServers) {
    if (!isServerBackupConfigured(db, server.id)) continue;
    // ─── По одному проходу на КАЖДЫЙ слой (BKP-F12) ────────────────────────
    //
    // Здесь стояло «prune работает по всему репозиторию, поэтому одной метки
    // достаточно» — и именно это допущение уничтожило свежий снимок платформы
    // на живом хосте. Теперь prune смотрит только свой слой (тег `instance:`),
    // а значит слой, для которого его не позвали, не чистится НИКОГДА: на
    // хосте панели (platform + sites) слой сайтов рос бы вечно, без ретенции и
    // с растущим счётом за S3.
    for (const instance of serverBackupInstances(server)) {
      try {
        const result = await runPrune(
          { db, executor: opts.executor },
          { serverId: server.id, instance },
        );
        if (!result.ok) {
          console.error(
            `[backup-prune-scheduler] ${server.id}/${instance}: ${result.error ?? result.reason ?? 'prune failed'}`,
          );
        }
      } catch (err) {
        console.error(`[backup-prune-scheduler] ${server.id}/${instance} FAILED:`, err);
      }
    }
  }
}

let pruneTimer: ReturnType<typeof setInterval> | null = null;
let pruneInitialTimer: ReturnType<typeof setTimeout> | null = null;
let pruneAlignTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Weekly `forget --prune` scheduling: a short startup catch-up run (mirrors
 * every sibling scheduler in this file — a panel that was down through the
 * last window should not wait up to a week for the next one) PLUS a
 * recurring tick aligned to the real weekly window (see `msUntilNextPruneWindow`)
 * so the "different window than the nightly backup" property is a literal
 * scheduled time, not just "whenever the panel happened to boot".
 *
 * NOT window-aware: the startup tick fires `INITIAL_PRUNE_DELAY_MS` after
 * boot regardless of what time it is, so a restart landing inside (or right
 * before) the nightly backup window CAN make this tick's `runPrune` collide
 * with a backup on the same repository — same class of risk as the other
 * boot-relative startup ticks in this file, not new here. `runPrune`'s
 * `--retry-lock=10m` (backup-prune.ts) is what makes that collision harmless
 * rather than something this scheduler needs to detect and avoid itself.
 */
export function schedulePrune(db: DbClient): void {
  if (pruneTimer || pruneInitialTimer || pruneAlignTimer) return;

  const run = (label: string) => {
    void runPruneScheduleTick(db).catch((err: unknown) => {
      // Belt and suspenders: runPruneScheduleTick already catches internally.
      console.error(`[backup-prune-scheduler] ${label} FAILED:`, err);
    });
  };

  pruneInitialTimer = setTimeout(() => run('Startup tick'), INITIAL_PRUNE_DELAY_MS);
  pruneInitialTimer.unref();

  pruneAlignTimer = setTimeout(() => {
    run('Weekly tick');
    pruneTimer = setInterval(() => run('Weekly tick'), WEEK_MS);
    pruneTimer.unref();
  }, msUntilNextPruneWindow(new Date()));
  pruneAlignTimer.unref();
}

/** Test hook: clears every prune timer so a suite does not leak them between cases. */
export function stopPruneScheduler(): void {
  if (pruneTimer) clearInterval(pruneTimer);
  if (pruneInitialTimer) clearTimeout(pruneInitialTimer);
  if (pruneAlignTimer) clearTimeout(pruneAlignTimer);
  pruneTimer = null;
  pruneInitialTimer = null;
  pruneAlignTimer = null;
}

/**
 * Stage 6, task 3 (docs/superpowers/plans/2026-08-15-backups-stage6-verification.md):
 * daily restore-drill tick, weekly `restic check` tick, and an independent
 * health-alert tick (deadman ping on success, webhook on alerts). All three
 * follow the exact same shape as `scheduleBackups`/`schedulePrune` above:
 * short startup catch-up + a recurring interval, both `unref`'d, idempotent,
 * with a stop hook — the same restart-survives-daily lesson those two carry
 * scars from (see this file's own module doc).
 *
 * WINDOWS — why 05:00 UTC (drill) and Wednesday 05:30 UTC (check): both hold
 * the repository lock (drill via `restic restore`, check via `restic check`),
 * so — per `PRUNE_WINDOW_*`'s own doc above — they must not routinely land on
 * top of the nightly backup (`fd-backup@.timer`: `OnCalendar 02:30` + up to
 * 30 min randomized delay + up to 1h runtime, finishes by 04:00 UTC at the
 * absolute latest) or the weekly prune (`PRUNE_WINDOW_*`: Sunday 04:30 UTC).
 * 05:00 UTC daily clears backup by a full hour, and clears prune's start by
 * 30 minutes on the one day (Sunday) they'd otherwise coincide. Check runs
 * 30 minutes after drill's own daily window, on a DIFFERENT day than prune
 * (Wednesday, not Sunday) — spacing it from drill too, even though nothing
 * in the plan strictly requires that (drill and check target the same
 * repository but neither holds an EXCLUSIVE lock the way `forget --prune`
 * does; the gap is cheap insurance, not a hard requirement). As with every
 * window in this file: this reduces collision FREQUENCY, not a guarantee of
 * zero — `runDrill`/`runCheck` both pass `--retry-lock=10m` to restic and
 * treat a lock/exit failure as non-fatal (see backup-drill.ts's module doc),
 * which is what actually makes an occasional collision harmless.
 */
export const DRILL_WINDOW_HOUR_UTC = 5;
export const DRILL_WINDOW_MINUTE_UTC = 0;

/** Milliseconds from `now` until the next daily drill window (UTC hour/minute).
 *  Same strictly-after-boundary rule as `msUntilNextPruneWindow`: `now`
 *  landing exactly on the window rolls to tomorrow rather than firing again. */
export function msUntilNextDrillWindow(
  now: Date,
  hourUtc: number = DRILL_WINDOW_HOUR_UTC,
  minuteUtc: number = DRILL_WINDOW_MINUTE_UTC,
): number {
  const target = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hourUtc, minuteUtc, 0, 0),
  );
  if (target.getTime() <= now.getTime()) {
    target.setUTCDate(target.getUTCDate() + 1);
  }
  return target.getTime() - now.getTime();
}

export interface DrillScheduleOpts {
  /** Injectable only for tests: production always uses runDrill's/listDrillCandidates's own default. */
  executor?: Executor;
  /** Injectable for deterministic tests; defaults to `() => new Date()`. */
  now?: () => Date;
  /** Injectable for deterministic tests; defaults to `Math.random`. */
  rng?: () => number;
}

/**
 * One daily drill pass: builds the candidate list (`listDrillCandidates`),
 * picks exactly ONE target across every configured server
 * (`selectDrillTarget` — a single pick per tick is the spec's own design,
 * see backup-drill.ts's doc: the oldest-drilled server wins, not a per-server
 * loop like backup/prune/check), and runs it (`runDrill`, which records the
 * outcome to `restore_drills` itself). A tick with no eligible target (no
 * server configured, or every configured server has zero snapshots) is a
 * silent no-op, not an error. Never throws — same discipline as
 * `runBackupScheduleTick`/`runPruneScheduleTick`, called off a bare timer
 * callback where an escaping exception takes the whole panel down.
 */
export async function runDrillScheduleTick(
  db: DbClient,
  opts: DrillScheduleOpts = {},
): Promise<void> {
  try {
    const candidates = await listDrillCandidates(db, { executor: opts.executor });
    const now = (opts.now ?? (() => new Date()))();
    const rng = opts.rng ?? Math.random;
    const target = selectDrillTarget(candidates, now, rng);
    if (!target) {
      console.log('[backup-drill-scheduler] no eligible drill target this tick');
      return;
    }
    await runDrill({ db, executor: opts.executor, now: opts.now }, target);
  } catch (err) {
    console.error('[backup-drill-scheduler] tick FAILED:', err);
  }
}

let drillTimer: ReturnType<typeof setInterval> | null = null;
let drillInitialTimer: ReturnType<typeof setTimeout> | null = null;
let drillAlignTimer: ReturnType<typeof setTimeout> | null = null;
/** Staggered after scheduleBackups(120s)/schedulePrune(150s). */
const INITIAL_DRILL_DELAY_MS = 180_000;

/** Daily restore-drill scheduling — see this section's module doc for the window choice. */
export function scheduleDrill(db: DbClient, opts: DrillScheduleOpts = {}): void {
  if (drillTimer || drillInitialTimer || drillAlignTimer) return;

  const run = (label: string) => {
    void runDrillScheduleTick(db, opts).catch((err: unknown) => {
      // Belt and suspenders: runDrillScheduleTick already catches internally.
      console.error(`[backup-drill-scheduler] ${label} FAILED:`, err);
    });
  };

  drillInitialTimer = setTimeout(() => run('Startup tick'), INITIAL_DRILL_DELAY_MS);
  drillInitialTimer.unref();

  drillAlignTimer = setTimeout(
    () => {
      run('Daily tick');
      drillTimer = setInterval(() => run('Daily tick'), DAY_MS);
      drillTimer.unref();
    },
    msUntilNextDrillWindow((opts.now ?? (() => new Date()))()),
  );
  drillAlignTimer.unref();
}

/** Test hook: clears every drill timer so a suite does not leak them between cases. */
export function stopDrillScheduler(): void {
  if (drillTimer) clearInterval(drillTimer);
  if (drillInitialTimer) clearTimeout(drillInitialTimer);
  if (drillAlignTimer) clearTimeout(drillAlignTimer);
  drillTimer = null;
  drillInitialTimer = null;
  drillAlignTimer = null;
}

export const CHECK_WINDOW_DAY_OF_WEEK = 3; // Wednesday (Date#getUTCDay())
export const CHECK_WINDOW_HOUR_UTC = 5;
export const CHECK_WINDOW_MINUTE_UTC = 30;

/** Milliseconds from `now` until the next weekly check window — identical shape
 *  to `msUntilNextPruneWindow`, just its own day/hour/minute constants. */
export function msUntilNextCheckWindow(
  now: Date,
  dayOfWeek: number = CHECK_WINDOW_DAY_OF_WEEK,
  hourUtc: number = CHECK_WINDOW_HOUR_UTC,
  minuteUtc: number = CHECK_WINDOW_MINUTE_UTC,
): number {
  const target = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hourUtc, minuteUtc, 0, 0),
  );
  const daysUntil = (dayOfWeek - target.getUTCDay() + 7) % 7;
  target.setUTCDate(target.getUTCDate() + daysUntil);
  if (target.getTime() <= now.getTime()) {
    target.setUTCDate(target.getUTCDate() + 7);
  }
  return target.getTime() - now.getTime();
}

export interface CheckScheduleOpts {
  executor?: Executor;
}

/**
 * One weekly pass: `runCheck` for every configured server (mirrors
 * `runPruneScheduleTick`'s own per-server loop and isolation — one server's
 * check failing never stops the rest, and this function itself never
 * throws). `runCheck` already logs and returns a non-fatal result on its
 * own failure; this loop only adds the "which server" context.
 */
export async function runCheckScheduleTick(
  db: DbClient,
  opts: CheckScheduleOpts = {},
): Promise<void> {
  const allServers = (() => {
    try {
      return db.select().from(servers).all();
    } catch (err) {
      console.error('[backup-check-scheduler] failed to read servers:', err);
      return [];
    }
  })();

  for (const server of allServers) {
    if (!isServerBackupConfigured(db, server.id)) continue;
    // Same as prune: `restic check` reads the repository, not an instance.
    const instance: BackupInstance = primaryBackupInstance(server);
    try {
      const result = await runCheck(
        { db, executor: opts.executor },
        { serverId: server.id, instance },
      );
      if (!result.ok) {
        console.error(
          `[backup-check-scheduler] ${server.id}/${instance}: ${result.error ?? 'check failed'}`,
        );
      }
    } catch (err) {
      console.error(`[backup-check-scheduler] ${server.id}/${instance} FAILED:`, err);
    }
  }
}

let checkTimer: ReturnType<typeof setInterval> | null = null;
let checkInitialTimer: ReturnType<typeof setTimeout> | null = null;
let checkAlignTimer: ReturnType<typeof setTimeout> | null = null;
/** Staggered after scheduleDrill's own 180s. */
const INITIAL_CHECK_DELAY_MS = 210_000;

/** Weekly `restic check --read-data-subset=1/7` scheduling — see this section's module doc for the window choice. */
export function scheduleCheck(db: DbClient, opts: CheckScheduleOpts = {}): void {
  if (checkTimer || checkInitialTimer || checkAlignTimer) return;

  const run = (label: string) => {
    void runCheckScheduleTick(db, opts).catch((err: unknown) => {
      console.error(`[backup-check-scheduler] ${label} FAILED:`, err);
    });
  };

  checkInitialTimer = setTimeout(() => run('Startup tick'), INITIAL_CHECK_DELAY_MS);
  checkInitialTimer.unref();

  checkAlignTimer = setTimeout(() => {
    run('Weekly tick');
    checkTimer = setInterval(() => run('Weekly tick'), WEEK_MS);
    checkTimer.unref();
  }, msUntilNextCheckWindow(new Date()));
  checkAlignTimer.unref();
}

/** Test hook: clears every check timer so a suite does not leak them between cases. */
export function stopCheckScheduler(): void {
  if (checkTimer) clearInterval(checkTimer);
  if (checkInitialTimer) clearTimeout(checkInitialTimer);
  if (checkAlignTimer) clearTimeout(checkAlignTimer);
  checkTimer = null;
  checkInitialTimer = null;
  checkAlignTimer = null;
}

// ── Health-alert tick: deadman ping on success, webhook on alerts ─────────

export interface HealthScheduleOpts {
  /** Injectable for deterministic tests; defaults to `() => new Date()`. */
  now?: () => Date;
  /** Injectable for tests — see backup-notify.ts's `NotifyDeps`. */
  notifyDeps?: NotifyDeps;
}

/**
 * Caller-owned across ticks so dedup actually dedups (`sendAlertWebhook`'s
 * contract, backup-notify.ts): a module-level singleton, mirroring every
 * other scheduler-owned timer handle in this file. Reset by
 * `stopHealthScheduler` so tests do not leak state into one another.
 */
let healthDedupState: AlertDedupState = { lastSentSignature: null };

/**
 * One health-alert pass (spec §12.3, §2 principle 3 — an alert on SILENCE
 * outranks an alert on error): evaluates current backup health exactly the
 * way `GET /api/backups/health` does (`evaluateBackupHealth` +
 * `aggregateBackupHealthInput`, backup-health.ts) and reacts one of two ways:
 *
 *   - Zero alerts (fully healthy): `pingDeadman` to the configured external
 *     watchdog URL — "I'm alive". The dedup state is reset here so a LATER
 *     recurrence of an alert that already fired once is treated as new, not
 *     silently suppressed by stale dedup state from before the panel
 *     recovered.
 *   - One or more alerts: `sendAlertWebhook`, deduplicated against
 *     `healthDedupState` so an unchanged alert set is not re-sent every tick.
 *
 * NAMED DECISION — the deadman ping is tied to `evaluateBackupHealth`'s own
 * `ok` (zero alerts), NOT to "did today's backup JOB succeed": the scheduler
 * that enqueues backup jobs (`runBackupScheduleTick`) only ever fires a job
 * row and returns — actual success/failure is known later, asynchronously,
 * by the worker, so there is no synchronous "the cycle just succeeded" event
 * for this tick to hook. `evaluateBackupHealth`'s `ok` is already the
 * authoritative "is the whole orchestrator healthy" signal, read from the
 * SAME `backup_runs`/`restore_drills` history `GET /api/backups/health`
 * itself reports — reusing it here keeps ONE source of truth instead of a
 * second, independent success tracker that could drift from what the health
 * endpoint says. It is also a STRICTLY BROADER guarantee than "backup job
 * succeeded today" would have been: it additionally covers drill/check
 * freshness and byte-shrink detection, matching spec §12.3's "the ping is
 * for the orchestrator as a whole", one ping, not per-site.
 *
 * Both settings (`DEADMAN_URL_SETTING_KEY`/`ALERT_WEBHOOK_URL_SETTING_KEY`)
 * are optional: an owner who has not configured either gets a tick that
 * evaluates health and does nothing further — no error, no noisy log. Never
 * throws — same discipline as every other scheduler tick in this file.
 */
export async function runHealthScheduleTick(
  db: DbClient,
  opts: HealthScheduleOpts = {},
): Promise<void> {
  try {
    const now = (opts.now ?? (() => new Date()))();
    const alerts = evaluateBackupHealth(aggregateBackupHealthInput(db, now));

    if (alerts.length === 0) {
      healthDedupState.lastSentSignature = null;
      const deadmanUrl = getDecryptedSetting(db, DEADMAN_URL_SETTING_KEY);
      if (deadmanUrl) await pingDeadman(deadmanUrl, opts.notifyDeps);
      return;
    }

    const webhookUrl = getDecryptedSetting(db, ALERT_WEBHOOK_URL_SETTING_KEY);
    if (webhookUrl) {
      await sendAlertWebhook(webhookUrl, alerts, {
        ...opts.notifyDeps,
        dedupState: healthDedupState,
      });
    }
  } catch (err) {
    console.error('[backup-health-scheduler] tick FAILED:', err);
  }
}

let healthTimer: ReturnType<typeof setInterval> | null = null;
let healthInitialTimer: ReturnType<typeof setTimeout> | null = null;
/** Staggered after scheduleCheck's own 210s. */
const INITIAL_HEALTH_DELAY_MS = 240_000;
/**
 * Hourly, deliberately independent of the daily backup/drill/weekly
 * check/prune cadences: this tick touches no restic repository and holds no
 * lock (`evaluateBackupHealth` only reads `backup_runs`/`restore_drills`;
 * `pingDeadman`/`sendAlertWebhook` are plain outbound HTTP), so there is no
 * collision to avoid, and a shorter cadence means silence or a fresh alert
 * is surfaced sooner rather than waiting for the next daily window. The
 * runbook documents setting the external watchdog's own grace period a
 * comfortable margin above this interval (docs/runbooks/09-backup-watchdog.md).
 */
const HEALTH_CHECK_INTERVAL_MS = 60 * 60 * 1000;

/** Hourly health-alert scheduling: startup catch-up + unref'd interval, idempotent, stop hook — as every sibling scheduler in this file. */
export function scheduleHealthChecks(db: DbClient, opts: HealthScheduleOpts = {}): void {
  if (healthTimer || healthInitialTimer) return;

  const run = (label: string) => {
    void runHealthScheduleTick(db, opts).catch((err: unknown) => {
      console.error(`[backup-health-scheduler] ${label} FAILED:`, err);
    });
  };

  healthInitialTimer = setTimeout(() => run('Startup tick'), INITIAL_HEALTH_DELAY_MS);
  healthInitialTimer.unref();

  healthTimer = setInterval(() => run('Hourly tick'), HEALTH_CHECK_INTERVAL_MS);
  healthTimer.unref();
}

/** Test hook: clears the health timer(s) and dedup state so a suite does not leak between cases. */
export function stopHealthScheduler(): void {
  if (healthTimer) clearInterval(healthTimer);
  if (healthInitialTimer) clearTimeout(healthInitialTimer);
  healthTimer = null;
  healthInitialTimer = null;
  healthDedupState = { lastSentSignature: null };
}
