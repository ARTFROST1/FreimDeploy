import { and, desc, eq, inArray } from 'drizzle-orm';
import { jobs, backupRuns, servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Job, BackupJobPayload } from '@fd/shared';
import { getExecutor, type PrivateKeyResolver } from '../lib/executor/index.js';
import {
  isServerBackupConfigured,
  serverBackupInstances,
  type BackupInstance,
} from './backup-provision.js';

/**
 * Panel-side orchestration of the backup agent (stage 4, task 2 of
 * docs/superpowers/plans/2026-08-15-backups-stage4-orchestration.md). The
 * agent itself (scripts/fd-backup) runs restic on the server; the panel never
 * runs restic directly. This module:
 *
 *   - starts one agent run over SSH (`systemctl start fd-backup@<instance>`,
 *     the same oneshot unit stage-3 provisioning enables the timer for —
 *     scripts/fd-backup@.service),
 *   - reads back the agent's own result file
 *     (/var/lib/frostdeploy-backup/last-<instance>.json — written by
 *     scripts/fd-backup, see its "─── Result ───" section),
 *   - records one `backup_runs` row per run,
 *   - and queues runs through the persistent `jobs` table so a crashed
 *     control plane never loses track of one (job-queue.ts's own lease
 *     mechanism, not a second lock — see the stage-4 plan's Global
 *     Constraints).
 */

/** Where scripts/fd-backup writes its own JSON result, one file per instance. */
function resultPath(instance: BackupInstance): string {
  return `/var/lib/frostdeploy-backup/last-${instance}.json`;
}

/**
 * NAMED RISK (a), confirmed by reading systemd's own unit
 * (scripts/fd-backup@.service) and its documented `Type=oneshot` semantics:
 * `systemctl start` on a oneshot unit blocks the CALLER until the unit's
 * start job finishes — i.e. until ExecStart's process exits — and returns
 * that process's exit status. There is no `--no-block` here, so this call is
 * synchronous with the whole backup run. The unit itself sets
 * `TimeoutStartSec=infinity` (a large first snapshot must not be killed as a
 * "hung start"); the one-hour ceiling lives INSIDE the agent (`timeout
 * $FD_BACKUP_MAX_SEC` around restic — RuntimeMaxSec is ignored for oneshot
 * units, аудит 2026-08-17).
 *
 * This timeout is set BELOW both that 3600s ceiling and job-queue.ts's own
 * MAX_LEASE_MS (45 min = 2 700 000ms — the cap on how long the queue keeps
 * renewing this job's lease automatically). Kept under MAX_LEASE_MS on
 * purpose: if a run somehow took longer than the queue is willing to keep
 * the lease alive for, we want OUR OWN timeout to fire first so this
 * function still gets to write a clean `backup_runs` row (ok=false,
 * error="timed out") — instead of the queue's periodic sweep silently
 * reclaiming an apparently-abandoned job with a generic "Worker lost" error
 * and no backup_runs row at all. See the stage-4 task report for why this
 * gap (a backup that legitimately needs the full hour) is left open rather
 * than widened here — MAX_LEASE_MS is shared queue infrastructure that
 * governs every job type, not something to change for backup alone.
 */
const BACKUP_UNIT_TIMEOUT_MS = 40 * 60_000;

/**
 * Насколько отчёт агента может «опережать назад» время запуска прогона —
 * запас на расхождение часов панели и клиентского сервера (BKP-F10).
 *
 * Часы разные: `started_at` пишет агент на чужом хосте, время запуска берёт
 * панель у себя. Без запаса сервер, отставший на пару секунд, давал бы ложный
 * провал на каждом прогоне. Две минуты — это заведомо больше типичного дрейфа
 * под systemd-timesyncd и заведомо меньше промежутка между прогонами (ночной
 * таймер — раз в сутки, ручной запуск — событие оператора), поэтому вчерашний
 * отчёт в окно не попадает никогда.
 *
 * Хост с по-настоящему сломанными часами будет валить прогоны с внятным
 * текстом (в ошибке печатается время отчёта) — это верное направление отказа:
 * громкий провал вместо тихого зелёного.
 */
const REPORT_CLOCK_SKEW_MS = 120_000;

/**
 * Отчёт агента относится к этому прогону, а не остался от предыдущего.
 * Экспортируется ради тестов: молчаливое «зелёный поверх упавшего» — тот
 * случай, где проверять надо саму границу, а не только счастливый путь.
 */
export function reportBelongsToRun(reportStartedAt: unknown, runStartedAt: string): boolean {
  if (typeof reportStartedAt !== 'string') return false;
  const reported = Date.parse(reportStartedAt);
  const started = Date.parse(runStartedAt);
  if (Number.isNaN(reported) || Number.isNaN(started)) return false;
  return reported >= started - REPORT_CLOCK_SKEW_MS;
}

export interface ResticSummary {
  snapshotId: string;
  bytesAdded: number;
  filesNew: number;
  filesChanged: number;
}

/**
 * restic's own documented exit codes for `backup`: 0 = clean; 3 = some
 * source files could not be read (permission, vanished mid-walk, …) but a
 * snapshot WAS still created — restic treats 3 as a warning, not a failed
 * backup. Any other code is a genuine failure (repository unreachable,
 * out of memory, killed, …) and no snapshot should be trusted.
 */
export function isResticRunOk(exitCode: number): boolean {
  return exitCode === 0 || exitCode === 3;
}

/**
 * Parses one restic `--json` summary line into the fields `backup_runs`
 * stores. Accepts either an already-parsed value (the common case: the
 * agent's last-<instance>.json embeds the summary object directly under
 * `restic_summary`) or a raw ndjson blob (multiple status lines plus a
 * trailing summary line) — restic's `backup --json` output is NDJSON, one
 * JSON object per line, and only the LAST line with
 * `"message_type":"summary"` is the one that matters; earlier lines are
 * periodic progress ("status") updates.
 *
 * Tolerant by design: a run that crashed mid-write, an agent that failed
 * before restic ever printed a summary, or a half-written/garbled line all
 * come back as `null` rather than throwing — a bad or missing summary must
 * never take down the job that is trying to record "no snapshot" honestly.
 */
export function parseResticSummary(json: unknown): ResticSummary | null {
  if (typeof json === 'string') {
    // Raw ndjson blob: scan from the end so a truncated FINAL line (the
    // write got cut off) is skipped in favour of the last complete summary
    // line, if any exists earlier in the stream.
    const lines = json.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim();
      if (!line) continue;
      let candidate: unknown;
      try {
        candidate = JSON.parse(line);
      } catch {
        continue; // truncated/garbled line — keep scanning backwards
      }
      const parsed = parseSummaryObject(candidate);
      if (parsed) return parsed;
    }
    return null;
  }
  return parseSummaryObject(json);
}

function parseSummaryObject(value: unknown): ResticSummary | null {
  if (value === null || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  if (obj.message_type !== 'summary') return null;
  const snapshotId = obj.snapshot_id;
  if (typeof snapshotId !== 'string' || snapshotId.length === 0) return null;
  const bytesAdded =
    typeof obj.data_added === 'number'
      ? obj.data_added
      : typeof obj.data_added_packed === 'number'
        ? obj.data_added_packed
        : 0;
  const filesNew = typeof obj.files_new === 'number' ? obj.files_new : 0;
  const filesChanged = typeof obj.files_changed === 'number' ? obj.files_changed : 0;
  return { snapshotId, bytesAdded, filesNew, filesChanged };
}

export interface RecordBackupRunInput {
  serverId: string;
  projectId?: string | null;
  scope: BackupInstance;
  instance: BackupInstance;
  startedAt: string;
  finishedAt: string | null;
  ok: boolean;
  exitCode: number | null;
  snapshotId?: string | null;
  bytesAdded?: number | null;
  filesNew?: number | null;
  filesChanged?: number | null;
  error?: string | null;
  manifestJson?: string | null;
  /** True for a run triggered by runPredeploySnapshot (backup-deploy-lock.ts). */
  predeploy?: boolean;
}

/** Writes one `backup_runs` row from the outcome of an agent run. */
export function recordBackupRun(db: DbClient, input: RecordBackupRunInput): void {
  db.insert(backupRuns)
    .values({
      serverId: input.serverId,
      projectId: input.projectId ?? null,
      scope: input.scope,
      instance: input.instance,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      ok: input.ok,
      exitCode: input.exitCode ?? null,
      snapshotId: input.snapshotId ?? null,
      bytesAdded: input.bytesAdded ?? null,
      filesNew: input.filesNew ?? null,
      filesChanged: input.filesChanged ?? null,
      error: input.error ?? null,
      manifestJson: input.manifestJson ?? null,
      predeploy: input.predeploy ?? false,
    })
    .run();
}

/**
 * Единый разбор отчёта агента (last-<instance>.json) в поля `backup_runs`.
 * Ровно один интерпретатор на файл — урок BKP-F21 («две программы читают
 * один файл разными парсерами»): и прогон, запущенный панелью
 * (performBackupRun), и жатва чужих прогонов (harvestAgentReports) обязаны
 * понимать отчёт одинаково, включая тонкости вроде «exit 3 — это успех» и
 * «ok=true, но базы уехали байтовыми копиями».
 */
export interface AgentReportOutcome {
  ok: boolean;
  exitCode: number | null;
  summary: ResticSummary | null;
  error: string | null;
}

export function interpretAgentReport(
  parsed: Record<string, unknown>,
  instance: BackupInstance,
): AgentReportOutcome {
  const exitCode = typeof parsed.exit_code === 'number' ? parsed.exit_code : null;
  const ok = exitCode !== null && isResticRunOk(exitCode);
  const summary = parseResticSummary(parsed.restic_summary);

  // ─── Отчёт агента читается ЦЕЛИКОМ, а не тремя полями (аудит 2026-08-17) ─
  //
  // Агент с BKP-F10 старательно пишет ПРИЧИНУ падения в `error` — а панель
  // это поле не читала вовсе: в UI приезжало голое «exited 1», и весь смысл
  // write_failure_result не выполнялся. И второе, хуже: `db_failed` не
  // смотрел никто. Ветка агента «снимок базы не удался» осознанно кладёт в
  // снимок живой файл (дыра хуже байтовой копии) и завершает restic нулём —
  // прогон с НИ ОДНОЙ честно снятой базой выглядел полностью зелёным.
  // Теперь это ok=true с текстом: снимок есть, но владелец должен видеть,
  // что базы в нём — байтовые копии, а не VACUUM-снимки.
  const agentError = typeof parsed.error === 'string' && parsed.error ? parsed.error : null;
  const dbFailed = Array.isArray(parsed.db_failed) ? parsed.db_failed.length : 0;
  const warnings = Array.isArray(parsed.warnings)
    ? (parsed.warnings as unknown[]).filter((w) => typeof w === 'string').join('; ')
    : '';
  let error: string | null = null;
  if (!ok) {
    const detail = agentError || warnings;
    error = `fd-backup@${instance} exited ${exitCode ?? 'unknown'}${detail ? `: ${detail}` : ''}`;
  } else if (dbFailed > 0) {
    error = `снимок создан, но ${dbFailed} баз(ы) не снялись VACUUM'ом — в бэкапе их живые байтовые копии (journalctl -u fd-backup@${instance})`;
  } else if (warnings) {
    error = warnings;
  }
  return { ok, exitCode, summary, error };
}

export interface BackupJobDeps {
  db: DbClient;
  resolvePrivateKey: PrivateKeyResolver;
}

export interface PerformBackupRunInput {
  serverId: string;
  instance: BackupInstance;
  projectId?: string | null;
  /** True when this run is a predeploy snapshot (runPredeploySnapshot), for the `backup_runs.predeploy` column. */
  predeploy?: boolean;
}

export interface PerformBackupRunResult {
  ok: boolean;
  error: string | null;
}

/**
 * The actual work of one backup run: start the agent unit over SSH, read
 * back its result file, record a `backup_runs` row. NEVER throws for an
 * expected failure (SSH transport, missing/garbled result file, restic
 * itself failing) — those are reported through the return value, because
 * this function has two callers with different failure policies:
 *
 *   - `runBackupJob` (below), the queued-job handler, which turns a failure
 *     into a thrown error so job-queue.ts records `jobs.status='failed'`;
 *   - `runPredeploySnapshot` (backup-deploy-lock.ts, stage-4 task 4), which
 *     must NEVER throw past itself — a predeploy snapshot is not allowed to
 *     block a deploy (spec principle 4) — and calls this directly, inline,
 *     with no job in between (see that module's header for why: the
 *     deploy job already holds this server exclusively by the time it runs,
 *     so waiting on a second QUEUED job for the same server would deadlock).
 *
 * `server not found` is still thrown — that is a genuine caller bug
 * (a stale/deleted serverId), not a runtime backup failure, and both
 * callers want to see it immediately rather than have it silently recorded
 * as `ok=false`.
 */
export async function performBackupRun(
  deps: BackupJobDeps,
  input: PerformBackupRunInput,
): Promise<PerformBackupRunResult> {
  const { db } = deps;
  const { serverId, instance } = input;
  const startedAt = new Date().toISOString();

  const server = db.select().from(servers).where(eq(servers.id, serverId)).get();
  if (!server) {
    throw new Error(`Server ${serverId} not found`);
  }

  let ok = false;
  let exitCode: number | null = null;
  let error: string | null = null;
  let summary: ResticSummary | null = null;

  try {
    const executor = await getExecutor(server, deps.resolvePrivateKey);
    const unit = `fd-backup@${instance}`;

    // `allowNonZero`: a non-zero exit here just means restic (or the agent
    // wrapper) failed — the AUTHORITATIVE outcome is the agent's own result
    // file below (its exit_code mirrors restic's, with the 0/3 distinction
    // isResticRunOk applies), not systemctl's coarse pass/fail. We still want
    // the call to resolve instead of throw so we get a chance to read that
    // file even after a non-zero exit.
    await executor.exec(
      'sudo',
      [process.env.FD_SYSTEMCTL_HELPER || '/usr/local/lib/frostdeploy/fd-systemctl', 'start', unit],
      {
        allowNonZero: true,
        timeout: BACKUP_UNIT_TIMEOUT_MS,
      },
    );

    const raw = await executor.readFile(resultPath(instance));
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    // ─── Отчёт обязан принадлежать ЭТОМУ прогону (BKP-F10) ─────────────────
    //
    // Файл один на инстанс и переписывается каждым прогоном, поэтому «файл
    // прочитался» и «прогон отчитался» — разные утверждения. Живой прогон
    // 2026-08-16: агент упал ДО записи результата, на диске остался вчерашний
    // отчёт с ok:true, и панель нарисовала зелёную строку поверх упавшего
    // бэкапа. Это опаснее любой из уже найденных проблем: провал, который
    // выглядит успехом, не чинят.
    //
    // Ненулевой код `systemctl` здесь намеренно не считается приговором (см.
    // allowNonZero выше) — но только потому, что отчёт авторитетнее. Отчёт
    // авторитетен ровно тогда, когда он свежий; проверяем это явно.
    if (!reportBelongsToRun(parsed.started_at, startedAt)) {
      throw new Error(
        `fd-backup@${instance} не оставил отчёт об этом прогоне ` +
          `(на сервере лежит отчёт от ${String(parsed.started_at ?? 'неизвестно когда')}) — ` +
          'агент, скорее всего, упал до записи результата; смотри ' +
          `journalctl -u fd-backup@${instance}`,
      );
    }

    const outcome = interpretAgentReport(parsed, instance);
    exitCode = outcome.exitCode;
    ok = outcome.ok;
    summary = outcome.summary;
    error = outcome.error;
  } catch (err) {
    // SSH transport failure, a result file that never appeared, or one that
    // did not parse as JSON — all land here. The run gets recorded as failed
    // (below) instead of leaving no trace at all.
    ok = false;
    error = err instanceof Error ? err.message : String(err);
  }

  recordBackupRun(db, {
    serverId,
    projectId: input.projectId ?? null,
    scope: instance,
    instance,
    startedAt,
    finishedAt: new Date().toISOString(),
    ok,
    exitCode,
    snapshotId: summary?.snapshotId ?? null,
    bytesAdded: summary?.bytesAdded ?? null,
    filesNew: summary?.filesNew ?? null,
    filesChanged: summary?.filesChanged ?? null,
    error,
    predeploy: input.predeploy ?? false,
  });

  return { ok, error };
}

/**
 * Handler for a `backup`-type job: run the agent on `job.serverId` and
 * record the result. Never leaves an unhandled rejection for the worker to
 * choke on — `performBackupRun` already turns every failure into a
 * `backup_runs` row with `ok=false` before this rethrows, so job-queue.ts's
 * own bookkeeping (attempts, `jobs.error`, status='failed') stays consistent
 * with how deploy jobs report failure (deploy-pipeline.ts rethrows too — see
 * handleDeployJob's outer catch) — startWorker's own per-job try/catch
 * (job-queue.ts) is what actually keeps a throw here from ever crashing the
 * worker process, so rethrowing after recording is safe.
 */
export async function runBackupJob(deps: BackupJobDeps, job: Job): Promise<void> {
  const payload = JSON.parse(job.payload) as BackupJobPayload;

  if (!job.serverId) {
    throw new Error('backup job has no serverId');
  }

  const { ok, error } = await performBackupRun(deps, {
    serverId: job.serverId,
    instance: payload.instance,
    projectId: job.projectId ?? null,
    predeploy: payload.predeploy ?? false,
  });

  if (!ok) {
    throw new Error(error ?? 'backup run failed');
  }
}

export interface EnqueueBackupInput {
  serverId: string;
  instance: BackupInstance;
  projectId?: string | null;
  /** Tags a run triggered right before a deploy (stage-4 task 4), for future retention (stage 5). */
  predeploy?: boolean;
}

export interface EnqueueBackupResult {
  jobId: string;
  /** true when an existing queued/running backup job for this server+instance was reused */
  coalesced: boolean;
}

/**
 * Queue a `backup` job, coalescing duplicates: mirrors enqueueDeploy's
 * dedup (job-queue.ts) but simpler, because a backup job carries no
 * user-facing row that needs cancel+swap (deploys own a `deployments` row
 * the UI polls; backups do not). If a job for the same server+instance is
 * already queued OR running, we just hand back that job instead of adding a
 * second one — running a second `systemctl start fd-backup@<instance>`
 * concurrently would race with scripts/fd-backup's own per-instance flock,
 * which already makes a second run a silent no-op (exit 0) rather than a
 * real second backup, so a duplicate job would only waste a queue slot.
 */
export function enqueueBackup(db: DbClient, input: EnqueueBackupInput): EnqueueBackupResult {
  return db.transaction((tx) => {
    const candidates = tx
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.type, 'backup'),
          eq(jobs.serverId, input.serverId),
          inArray(jobs.status, ['queued', 'running']),
        ),
      )
      .all();

    const existing = candidates.find((j) => {
      try {
        return (JSON.parse(j.payload) as BackupJobPayload).instance === input.instance;
      } catch {
        return false;
      }
    });

    if (existing) {
      return { jobId: existing.id, coalesced: true };
    }

    const payload: BackupJobPayload = {
      instance: input.instance,
      ...(input.predeploy ? { predeploy: true } : {}),
    };

    const jobRow = tx
      .insert(jobs)
      .values({
        type: 'backup',
        projectId: input.projectId ?? null,
        serverId: input.serverId,
        payload: JSON.stringify(payload),
        status: 'queued',
      })
      .returning({ id: jobs.id })
      .get();

    return { jobId: jobRow.id, coalesced: false };
  });
}

// ── Жатва отчётов агента (BKP-F22) ──────────────────────────────────────────

/** Один вписанный жатвой прогон — для логов и тестов. */
export interface HarvestedRun {
  serverId: string;
  instance: BackupInstance;
  startedAt: string;
  ok: boolean;
}

/**
 * Вписывает в `backup_runs` прогоны, которые агент сделал БЕЗ панели.
 *
 * BKP-F22: расписаний два — `fd-backup@<instance>.timer` на хосте (боевой
 * ночной путь, 02:30 UTC + разброс) и суточный тик самой панели. Строку в
 * `backup_runs` писал только панельный путь, поэтому ночные прогоны были
 * невидимы: история молчала, а `backup-health` считал возраст по своим
 * прогонам и НЕ заметил бы провал ночного. Жатва читает одно-слотовый отчёт
 * агента (last-<instance>.json) с каждого настроенного сервера и вписывает
 * его, если он новее всего, что уже записано.
 *
 * Дедупликация — двумя независимыми правилами, оба обязаны промолчать,
 * чтобы отчёт был вписан:
 *
 *  1. `snapshot_id` уже есть в `backup_runs` этого сервера → отчёт описывает
 *     уже записанный прогон (панельный путь пишет строку сам).
 *  2. `started_at` отчёта не позже конца последней записанной строки слоя
 *     (finishedAt, при его отсутствии — startedAt). Часы панели и агента
 *     разные: панельная строка получает startedAt ДО старта агента, поэтому
 *     сравнение с startedAt дублировало бы каждый только что записанный
 *     прогон; конец строки же всегда позже конца агентского прогона.
 *
 * Сервер с активной backup-джобой пропускается целиком: между завершением
 * агента и записью строки панельным путём есть окно, где отчёт уже новый, а
 * строки ещё нет — жатва в этом окне вписала бы дубль. Очередь держит не
 * больше одной джобы на сервер, так что пропуск честный и короткий — жатва
 * догонит на следующем тике, когда правило 1 уже увидит строку.
 *
 * Не бросает никогда (вызывается из таймер-колбэков планировщика): любой
 * отказ по одному серверу — warn и дальше.
 */
export async function harvestAgentReports(deps: BackupJobDeps): Promise<HarvestedRun[]> {
  const { db } = deps;
  const recorded: HarvestedRun[] = [];

  const allServers = db.select().from(servers).all();
  for (const server of allServers) {
    if (!isServerBackupConfigured(db, server.id)) continue;

    const activeJob = db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.type, 'backup'),
          eq(jobs.serverId, server.id),
          inArray(jobs.status, ['queued', 'running']),
        ),
      )
      .get();
    if (activeJob) continue;

    let executor;
    try {
      executor = await getExecutor(server, deps.resolvePrivateKey);
    } catch (err) {
      console.warn(
        `[backup-harvest] ${server.id}: executor unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    for (const instance of serverBackupInstances(server)) {
      try {
        const raw = await executor.readFile(resultPath(instance));
        const parsed = JSON.parse(raw) as Record<string, unknown>;

        const startedAt = typeof parsed.started_at === 'string' ? parsed.started_at : null;
        if (startedAt === null || Number.isNaN(Date.parse(startedAt))) continue;
        const finishedAt =
          typeof parsed.finished_at === 'string' && !Number.isNaN(Date.parse(parsed.finished_at))
            ? parsed.finished_at
            : null;

        const outcome = interpretAgentReport(parsed, instance);

        // Правило 1: снимок уже записан (каким угодно путём).
        if (outcome.summary?.snapshotId) {
          const known = db
            .select({ id: backupRuns.id })
            .from(backupRuns)
            .where(
              and(
                eq(backupRuns.serverId, server.id),
                eq(backupRuns.snapshotId, outcome.summary.snapshotId),
              ),
            )
            .get();
          if (known) continue;
        }

        // Правило 2: отчёт должен быть строго новее КОНЦА последней строки.
        const latest = db
          .select({ startedAt: backupRuns.startedAt, finishedAt: backupRuns.finishedAt })
          .from(backupRuns)
          .where(and(eq(backupRuns.serverId, server.id), eq(backupRuns.instance, instance)))
          .orderBy(desc(backupRuns.startedAt))
          .limit(1)
          .get();
        if (latest) {
          const boundary = Date.parse(latest.finishedAt ?? latest.startedAt);
          if (!(Date.parse(startedAt) > boundary)) continue;
        }

        recordBackupRun(db, {
          serverId: server.id,
          scope: instance,
          instance,
          startedAt,
          finishedAt,
          ok: outcome.ok,
          exitCode: outcome.exitCode,
          snapshotId: outcome.summary?.snapshotId ?? null,
          bytesAdded: outcome.summary?.bytesAdded ?? null,
          filesNew: outcome.summary?.filesNew ?? null,
          filesChanged: outcome.summary?.filesChanged ?? null,
          error: outcome.error,
        });
        recorded.push({ serverId: server.id, instance, startedAt, ok: outcome.ok });
        console.log(
          `[backup-harvest] ${server.id}/${instance}: вписан прогон агента от ${startedAt} (ok=${outcome.ok})`,
        );
      } catch (err) {
        console.warn(
          `[backup-harvest] ${server.id}/${instance}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return recorded;
}
