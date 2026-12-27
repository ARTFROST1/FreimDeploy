import { completeJob } from '../queue/job-queue.js';
import { enqueueBackup, performBackupRun, type BackupJobDeps } from './backup-orchestrator.js';
import { isServerBackupConfigured, type BackupInstance } from './backup-provision.js';

/**
 * Stage 4, task 4 (docs/superpowers/plans/2026-08-15-backups-stage4-orchestration.md).
 *
 * Despite the filename (kept from the plan's file list), this module does
 * NOT implement a second lock. `claimNextJob` (job-queue.ts) already
 * serializes ANY two jobs that share a `server_id` — its predicate has no
 * `type` filter, so a queued `backup` job for a server cannot be claimed
 * while a `deploy` job for that same server is `running`, and vice versa
 * (confirmed by the invariant test in
 * `server/src/pipeline/__tests__/backup-deploy-lock.test.ts`, which reads
 * `claimNextJob`'s SQL directly). Deploy↔backup exclusion is therefore a
 * FREE consequence of the queue's existing per-server serialization — see
 * the stage-4 task 4 report for the full ruling.
 *
 * What this module DOES add is the predeploy snapshot: taking a
 * best-effort "state before this deploy" backup right before
 * handleDeployJob starts touching anything.
 *
 * NAMED RISK — why this runs INLINE and not as a second queued job:
 *
 * A predeploy snapshot that "waits for its own backup job to finish" sounds
 * like the natural design (mirrors how the daily scheduler works — enqueue,
 * let the worker claim it). It cannot work here: by the time
 * handleDeployJob runs, the deploy job that is calling this function is
 * ALREADY the one 'running' job holding this server's exclusivity (that is
 * what got it claimed in the first place). A backup job enqueued for the
 * same serverId would sit 'queued' forever — claimNextJob will never select
 * it while the deploy job is 'running' — so polling for it to finish would
 * deadlock the deploy on itself.
 *
 * RULING (option B from the stage-4 plan): since the deploy job already
 * holds this server exclusively (the queue's own invariant), taking the
 * snapshot INLINE, in-process, through the same executor logic
 * `runBackupJob` uses (`performBackupRun`) is exactly as safe as a queued
 * backup job would have been — nothing else can touch this server's backup
 * or deploy state while this runs — with none of the deadlock. Crash safety
 * is inherited from the deploy job itself: if the control plane dies
 * mid-snapshot, the deploy job's own lease lapses and job-queue.ts's sweep
 * fails the WHOLE deploy job (predeploy step included); a retried/re-queued
 * deploy takes a fresh predeploy snapshot from the top. There is no separate
 * state to recover.
 *
 * A `jobs` row is still created (via `enqueueBackup`, tagged
 * `predeploy: true`) purely for bookkeeping/audit and the stage-5 tag this
 * plan calls for — NOT to hand it to the worker. It is completed directly,
 * right here, the moment the inline run finishes. This is safe without
 * reusing `claimNextJob`'s locking UPDATE: nothing else can ever claim a
 * 'queued' job for a serverId that already has a 'running' job (the same
 * predicate that makes the whole scheme deadlock-free in the first place),
 * so there is no race to guard against between the insert and the manual
 * completeJob call below.
 *
 * COST OF BEING WRONG: if this analysis were wrong and a queued job could
 * somehow be claimed concurrently, the SAME server would get backed up
 * twice in parallel — wasteful (a second `systemctl start fd-backup@...`
 * while one is already running) but not data-unsafe, because
 * scripts/fd-backup's own per-instance flock (see backup-orchestrator.ts's
 * `enqueueBackup` doc) turns a genuinely concurrent second run into a
 * silent no-op, not corruption. The queue invariant test pins this down so
 * a future queue change cannot silently reopen it.
 *
 * Failure of the snapshot itself is ALWAYS swallowed here: backup must
 * never gate a deploy (spec principle 4, §9.4). A missing/broken backup
 * config, an SSH failure, restic itself failing — none of it should stop
 * the deploy; it is only logged to the deploy's own log stream.
 */
export async function runPredeploySnapshot(
  deps: BackupJobDeps,
  server: { id: string; isLocal: boolean },
  projectId: string,
  onLog: (line: string) => void,
): Promise<void> {
  return runInlineSnapshot(deps, server.id, projectId, onLog, 'Predeploy snapshot', 'deploy');
}

/**
 * §6.10: тот же внеочередной снимок, но перед ВОССТАНОВЛЕНИЕМ.
 *
 * Восстановление перезаписывает живые данные проекта, и до этой функции
 * отменить его было нечем: единственной страховкой оставался ночной снимок,
 * то есть до суток работы сайта. Снимок берётся ровно перед стадией `apply` —
 * позже нельзя (данные уже заменены), раньше незачем (восстановление может не
 * дойти до записи, и снимок был бы потрачен впустую).
 *
 * Почему это законно делать ИНЛАЙНОМ — ровно те же рассуждения, что у
 * предделойного снимка выше: джоб восстановления уже держит ЦЕЛЕВОЙ сервер
 * эксклюзивно (`claimNextJob` сериализует по `server_id` без фильтра по типу),
 * поэтому очередь никого сюда не пустит, а второй, поставленный в очередь
 * backup-джоб на тот же сервер просто не мог бы быть забран — дедлок.
 *
 * Провал снимка НЕ блокирует восстановление, и это решение, а не упущение:
 * восстановление запрашивает владелец явно, с повторным вводом пароля, и
 * ровно в тот момент, когда что-то уже сломалось. «Нельзя восстановиться,
 * потому что не снялся бэкап» — отказ в обслуживании в худшую минуту. Факт
 * провала уезжает в `details` строки `restore_runs` (вызывающий), а сам
 * снимок — с флагом `predeploy`, который защищает его от ретенции 21 день
 * (`backup-retention.ts`): внеочередной снимок перед разрушительной операцией
 * — ровно тот, который нельзя потерять через неделю.
 */
export async function runPreRestoreSnapshot(
  deps: BackupJobDeps,
  serverId: string,
  projectId: string | null,
  onLog: (line: string) => void,
): Promise<void> {
  return runInlineSnapshot(deps, serverId, projectId, onLog, 'Pre-restore snapshot', 'restore');
}

async function runInlineSnapshot(
  deps: BackupJobDeps,
  serverId: string,
  projectId: string | null,
  onLog: (line: string) => void,
  label: string,
  /** Что продолжится, если снимок не удался — для текста предупреждения. */
  continues: string,
): Promise<void> {
  const { db } = deps;
  const server = { id: serverId };

  // No backup ever configured for this server → transparent no-op. Existing
  // deploys (and restores) on servers that never opted into backups must be
  // byte-identical to before — no SSH call, no log noise, no jobs row.
  if (!isServerBackupConfigured(db, server.id)) return;

  // ALWAYS the sites instance, on every server including the panel's own
  // host (BKP-F2). A predeploy snapshot exists to protect what THIS DEPLOY
  // can damage: the project's `shared/` tree — a bad migration, a build that
  // writes over uploads. That is the sites layer by definition. The earlier
  // `isLocal ? 'platform' : 'sites'` snapshotted the panel's own database
  // before deploying a site on the same host: a real snapshot of the wrong
  // data, which reads as protection in the log and provides none.
  const instance: BackupInstance = 'sites';
  let jobId: string | null = null;

  try {
    const enqueued = enqueueBackup(db, {
      serverId: server.id,
      instance,
      projectId,
      predeploy: true,
    });

    if (enqueued.coalesced) {
      // A backup for this server was already queued (e.g. the daily
      // scheduler raced us) or — impossible per the invariant above, but
      // handled defensively — already running. Either way, running a
      // second one inline here would race scripts/fd-backup's own flock for
      // no benefit; let the existing job run its course (the worker will
      // pick it up once this deploy job releases the server) and move on.
      onLog(`${label} (${instance}) skipped — a backup for this server is already queued`);
      return;
    }

    jobId = enqueued.jobId;
    onLog(`==> ${label} (${instance})`);

    const result = await performBackupRun(deps, {
      serverId: server.id,
      instance,
      projectId,
      predeploy: true,
    });
    completeJob(db, jobId, result.ok ? undefined : (result.error ?? 'snapshot failed'));

    onLog(
      result.ok
        ? `<== ${label} done`
        : `⚠ ${label} failed (${continues} continues): ${result.error}`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (jobId) completeJob(db, jobId, message);
    onLog(`⚠ ${label} failed (${continues} continues): ${message}`);
  }
}
