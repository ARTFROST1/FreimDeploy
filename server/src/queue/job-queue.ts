import { and, eq, inArray, isNotNull, lt, ne, notExists, sql } from 'drizzle-orm';
import type { DbClient } from '@fd/db';
import { jobs, deployments, projects, services } from '@fd/db';
import type { DeployJobPayload, Job, JobType, TriggeredBy } from '@fd/shared';

const LEASE_MS = 60_000;
const HEARTBEAT_MS = 20_000;
const POLL_MS = 2_000;
/**
 * Hard ceiling on how long a job may keep renewing its lease. Past this a
 * genuinely hung handler stops being heart-beaten, so its lease lapses and the
 * periodic sweep can reclaim it instead of it holding the queue forever
 * (AUDIT T4.5). Set well above the deploy timeout.
 */
export const DEFAULT_MAX_LEASE_MS = 45 * 60_000;

/**
 * §6.17: потолок обязан быть ПО ТИПУ, а не один на очередь.
 *
 * Лиз — это не только «джоб ещё жив»: пока он не протух, `claimNextJob` не
 * отдаёт НИ ОДИН другой джоб того же сервера. Потолок в 45 минут короче
 * собственного бюджета восстановления (`backup-restore.ts`: 60 минут на
 * `restic restore` + 30 минут на хелпер `fd-restore-apply`, плюс не
 * ограниченные таймаутом локальные стадии между ними). На большом дереве
 * сердцебиение умолкало бы посреди работы, `sweepExpiredJobs` уводил бы джоб в
 * `failed` — и снимал эксклюзивность сервера, пока восстановление продолжает
 * писать в `shared/`. Деплой в тот же каталог поехал бы параллельно.
 *
 * Сегодня реальные восстановления идут секунды, поэтому вживую это не
 * стреляло ни разу; выстрелит на первом же большом дереве.
 *
 * Значение — не «побольше на всякий случай», а сумма стадий с запасом:
 * потолок обязан ПЕРЕЖИВАТЬ самый долгий законный прогон, иначе смысл
 * теряется; замок — `queue/__tests__/lease-budget.test.ts`, он читает бюджеты
 * из самого `backup-restore.ts`.
 */
const MAX_LEASE_MS_BY_TYPE: Partial<Record<JobType, number>> = {
  restore: 3 * 60 * 60_000,
};

/** Потолок продления лиза для джоба этого типа. */
export function maxLeaseMsFor(type: JobType): number {
  return MAX_LEASE_MS_BY_TYPE[type] ?? DEFAULT_MAX_LEASE_MS;
}
/** How often to reclaim jobs whose lease expired (dead worker or hung handler). */
const SWEEP_INTERVAL_MS = LEASE_MS;

export class DeployConflictError extends Error {
  constructor(public readonly jobId: string) {
    super('Deploy already running for this project');
    this.name = 'DeployConflictError';
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function leaseIso(): string {
  return new Date(Date.now() + LEASE_MS).toISOString();
}

export interface EnqueueDeployInput {
  projectId: string;
  serverId: string;
  sha: string;
  commitMsg: string | null;
  triggeredBy: TriggeredBy;
  force: boolean;
}

export interface EnqueueResult {
  jobId: string;
  deploymentId: string;
  /** true when an already-queued deploy for this project was replaced */
  coalesced: boolean;
}

/**
 * Enqueue a deploy. Semantics (CapRover-style coalescing):
 * - a QUEUED deploy for the same project is REPLACED (its deployment row
 *   is cancelled, the job payload swapped) — pushing twice deploys once;
 * - a RUNNING deploy for the same project does not block enqueueing: the
 *   new job waits until the per-server serialization lets it run.
 */
export function enqueueDeploy(db: DbClient, input: EnqueueDeployInput): EnqueueResult {
  // The whole insert-deployment + coalesce (find-queued → cancel+swap | insert)
  // sequence must be atomic. Without the transaction two concurrent enqueues can
  // both see "no queued job" and each INSERT one, producing two queued deploys
  // for the same project — a double deploy (AUDIT T2.8).
  return db.transaction((tx) => {
    const deploymentRow = tx
      .insert(deployments)
      .values({
        projectId: input.projectId,
        commitSha: input.sha,
        commitMsg: input.commitMsg,
        status: 'queued',
        triggeredBy: input.triggeredBy,
      })
      .returning({ id: deployments.id })
      .get();

    const payload: DeployJobPayload = {
      sha: input.sha,
      force: input.force,
      triggeredBy: input.triggeredBy,
      deploymentId: deploymentRow.id,
    };

    const queued = tx
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.type, 'deploy'),
          eq(jobs.projectId, input.projectId),
          eq(jobs.status, 'queued'),
        ),
      )
      .get();

    if (queued) {
      const oldPayload = JSON.parse(queued.payload) as DeployJobPayload;
      tx.update(deployments)
        .set({ status: 'cancelled', finishedAt: nowIso() })
        .where(eq(deployments.id, oldPayload.deploymentId))
        .run();
      tx.update(jobs)
        .set({ payload: JSON.stringify(payload) })
        .where(eq(jobs.id, queued.id))
        .run();
      return { jobId: queued.id, deploymentId: deploymentRow.id, coalesced: true };
    }

    const jobRow = tx
      .insert(jobs)
      .values({
        type: 'deploy',
        projectId: input.projectId,
        serverId: input.serverId,
        payload: JSON.stringify(payload),
        status: 'queued',
      })
      .returning({ id: jobs.id })
      .get();

    return { jobId: jobRow.id, deploymentId: deploymentRow.id, coalesced: false };
  });
}

/**
 * Cancel a queued (not yet claimed) deploy for a project.
 *
 * Mirrors the coalesce read in enqueueDeploy (job-queue.ts:82-92): the queued
 * job for a project is found by type+projectId+status, then its JSON payload
 * is parsed and checked against the target deploymentId as a safety match
 * (defense in depth — only one queued deploy job can exist per project by the
 * coalescing invariant, T2.8).
 *
 * Returns false — doing nothing — when there is no longer a queued job
 * matching this deployment (e.g. it was claimed by the worker in the window
 * between the caller's status read and this transaction). The caller must NOT
 * treat false as success; it should fall back to the running-deploy
 * cancellation path instead.
 */
export function cancelQueuedDeploy(db: DbClient, projectId: string, deploymentId: string): boolean {
  return db.transaction((tx) => {
    const queued = tx
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, 'deploy'), eq(jobs.projectId, projectId), eq(jobs.status, 'queued')))
      .get();

    if (!queued) return false;

    let payload: DeployJobPayload;
    try {
      payload = JSON.parse(queued.payload) as DeployJobPayload;
    } catch {
      // Malformed payload on a user-facing cancel must not 500 — degrade to
      // "no match" so the route's honest fallthrough (running-deploy path)
      // handles it instead.
      return false;
    }
    if (payload.deploymentId !== deploymentId) return false;

    tx.update(jobs)
      .set({ status: 'cancelled', finishedAt: nowIso() })
      .where(eq(jobs.id, queued.id))
      .run();

    tx.update(deployments)
      .set({ status: 'cancelled', finishedAt: nowIso() })
      .where(eq(deployments.id, deploymentId))
      .run();

    return true;
  });
}

/**
 * Atomically claim the oldest runnable queued job.
 * Serialization rule: at most ONE running job per server; different servers
 * deploy in parallel. Claiming is a single UPDATE...RETURNING statement, so
 * two workers can never claim the same job.
 */
export function claimNextJob(db: DbClient): Job | null {
  const claimed = db.all<Job & { project_id: string | null }>(sql`
    UPDATE jobs
    SET status = 'running',
        started_at = ${nowIso()},
        lease_expires_at = ${leaseIso()},
        attempts = attempts + 1
    WHERE id = (
      SELECT j.id FROM jobs j
      WHERE j.status = 'queued'
        AND (j.server_id IS NULL OR j.server_id NOT IN (
          SELECT server_id FROM jobs
          WHERE status = 'running' AND server_id IS NOT NULL
        ))
      ORDER BY j.created_at ASC, j.rowid ASC
      LIMIT 1
    )
    RETURNING *
  `);
  if (claimed.length === 0) return null;
  const row = claimed[0]! as unknown as Record<string, unknown>;
  // Raw RETURNING gives snake_case columns — normalize to the Job shape
  return {
    id: row.id as string,
    type: row.type as JobType,
    projectId: (row.project_id as string) ?? null,
    serverId: (row.server_id as string) ?? null,
    payload: row.payload as string,
    status: 'running',
    leaseExpiresAt: (row.lease_expires_at as string) ?? null,
    attempts: row.attempts as number,
    error: (row.error as string) ?? null,
    createdAt: row.created_at as string,
    startedAt: (row.started_at as string) ?? null,
    finishedAt: (row.finished_at as string) ?? null,
  };
}

export function renewLease(db: DbClient, jobId: string): void {
  db.update(jobs).set({ leaseExpiresAt: leaseIso() }).where(eq(jobs.id, jobId)).run();
}

export function completeJob(db: DbClient, jobId: string, error?: string): void {
  db.update(jobs)
    .set({
      status: error ? 'failed' : 'success',
      error: error ?? null,
      finishedAt: nowIso(),
      leaseExpiresAt: null,
    })
    .where(eq(jobs.id, jobId))
    .run();
}

/**
 * Task П7 review (Medium): this sweep is the SECOND place a deployment can
 * reach a terminal `deployments.status` — the first is `handleDeployJob`
 * itself (see `worker-bootstrap.ts`'s `notifyDeployOutcome`, hung on the
 * `deploy` handler's `.finally()`). A job whose lease expired here never ran
 * through that handler in THIS process at all (its owner was a dead worker
 * from before a crash/restart), so nothing else in the system will ever call
 * `sendDeployNotification` for it — exactly the "owner isn't watching the
 * tab" scenario this feature exists for. Notified via an injected callback,
 * not a direct import of notify-service.ts: job-queue.ts is queue
 * infrastructure (drizzle + @fd/db + @fd/shared only, no service-layer
 * imports anywhere else in this file) and stays testable/usable without ever
 * knowing settings/crypto/fetch exist. `startWorker` wires the real callback
 * from `worker-bootstrap.ts`, which already has `db` and the notify service.
 */
export type ExpiredDeployListener = (deploymentId: string, projectId: string | null) => void;

/**
 * Дефект F-4 (живой прогон QA, 28.08.2026). `projects.status` — ТРЕТЬЯ
 * колонка, которую надо компенсировать за мёртвым воркером, наравне с
 * `jobs.status` и `deployments.status`. Её ставит в `'deploying'` сам
 * пайплайн (`deploy-pipeline.ts`, старт деплоя) и возвращает в
 * `'active'`/`'error'`/`'created'` ТОЛЬКО из своего же пути исполнения. Если
 * процесс убили посреди сборки, ни одна из тех строк не выполнится, и колонка
 * остаётся `'deploying'` НАВСЕГДА: шапка проекта в панели держит
 * «Пересобрать»/«Задеплоить последний» выключенными, пока какой-нибудь другой
 * деплой случайно не перекрасит колонку.
 *
 * Целевой статус — `'error'`: ровно то, что пишет `fail` в самом пайплайне,
 * когда деплой падает. Прерванный рестартом деплой — отказ, а не отмена.
 *
 * Две калитки, обе обязательные:
 *
 *  1. Зовётся ТОЛЬКО из ветки `result.changes > 0` (см. `sweepExpiredJobs`):
 *     деплой, дошедший до терминального статуса другим путём, уже прошёл через
 *     пайплайновские `active`/`error`/`created` — перекрашивать нечего.
 *  2. `notExists(...)` — у проекта не должно быть ДРУГОГО `running`-деплоя.
 *     Обычно его и быть не может (очередь сериализует `claimNextJob` по
 *     `server_id`, а проект живёт на одном сервере), но `jobs.server_id` —
 *     снимок на момент постановки: у джоба, осиротевшего ДО переезда проекта
 *     на другой сервер, и у свежего джоба серверы разные, и предикат claim'а
 *     их друг от друга не удержит. Тогда `'deploying'` принадлежит ЖИВОМУ
 *     деплою — сбросить колонку значило бы соврать панели про идущий прямо
 *     сейчас деплой. Сам подметаемый джоб исключён из подзапроса явно (`ne`),
 *     а не только потому, что `completeJob` выше уже увёл его в `failed`:
 *     калитка не должна зависеть от порядка операций.
 *
 * `eq(projects.status, 'deploying')` — третья, более мелкая страховка: проект,
 * который владелец успел остановить (`'stopped'`) или который уже позеленел,
 * трогать незачем.
 *
 * §8.13: колонок на самом деле ДВЕ, и вторая — `services.status`. Её тем же
 * `'deploying'` красит `ensureServiceRow` в начале мультисервисного деплоя, и
 * возвращает обратно тоже только собственный путь пайплайна. Мёртвый воркер
 * оставлял карточки сервисов «деплоится» навсегда — кнопки это не блокирует,
 * но панель врёт до следующего УСПЕШНОГО деплоя. Обе колонки компенсируются
 * ЗДЕСЬ, под одними и теми же калитками (инвариант 15 карты пайплайна: точка
 * компенсации одна, отдельного прохода по таблице `services` быть не должно).
 */
function releaseProjectFromDeploying(
  db: DbClient,
  projectId: string | null,
  sweptJobId: string,
): void {
  if (!projectId) return;
  // Одна калитка на оба апдейта: у проекта нет ДРУГОГО живого деплоя. Считается
  // подзапросом, а не отдельным SELECT'ом, чтобы предикат оставался частью
  // самих UPDATE'ов — между чтением и записью иначе влезала бы гонка с
  // claimNextJob.
  const noLiveDeploy = notExists(
    db
      .select({ one: sql`1` })
      .from(jobs)
      .where(
        and(
          eq(jobs.type, 'deploy'),
          eq(jobs.projectId, projectId),
          eq(jobs.status, 'running'),
          ne(jobs.id, sweptJobId),
        ),
      ),
  );
  db.update(projects)
    .set({ status: 'error', updatedAt: nowIso() })
    .where(and(eq(projects.id, projectId), eq(projects.status, 'deploying'), noLiveDeploy))
    .run();
  // Зеркало ветки отказа пайплайна (`deploy-pipeline.ts`: строки сервисов
  // проекта из 'deploying' уходят в 'error'): скоуп — проект целиком, фильтр —
  // ровно `'deploying'`, поэтому остановленный или уже позеленевший сервис
  // остаётся как был.
  db.update(services)
    .set({ status: 'error', updatedAt: nowIso() })
    .where(and(eq(services.projectId, projectId), eq(services.status, 'deploying'), noLiveDeploy))
    .run();
}

/**
 * Startup sweep: any job still 'running' with an expired (or missing) lease
 * belonged to a dead worker. Fail it and fail its deployment row, so no
 * deployment is ever stuck at 'building' forever — and (defect F-4, §8.13)
 * release the project's own `status` column AND its service rows from
 * 'deploying', which nothing else in the system would ever reset once the
 * pipeline process is gone.
 *
 * Called from exactly two places, both inside `startWorker`: the synchronous
 * boot sweep and the periodic one. Both get the same compensation, because
 * there is only this one implementation — do not grow a second reconcile path
 * next to it.
 */
export function sweepExpiredJobs(db: DbClient, onExpiredDeploy?: ExpiredDeployListener): number {
  const expired = db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.status, 'running'),
        isNotNull(jobs.leaseExpiresAt),
        lt(jobs.leaseExpiresAt, nowIso()),
      ),
    )
    .all();

  for (const job of expired) {
    completeJob(db, job.id, 'Worker lost (lease expired)');
    if (job.type === 'deploy') {
      const payload = JSON.parse(job.payload) as DeployJobPayload;
      const result = db
        .update(deployments)
        .set({
          status: 'failed',
          error: 'Interrupted: control plane restarted during deploy',
          finishedAt: nowIso(),
        })
        .where(
          and(
            eq(deployments.id, payload.deploymentId),
            inArray(deployments.status, ['queued', 'building', 'deploying']),
          ),
        )
        .run();
      // Only compensate when THIS call actually flipped the row — a 0-row
      // match means the deployment already reached a terminal status some
      // other way (e.g. it raced `handleDeployJob`'s own terminal write,
      // which already went through the normal notify path AND already
      // restored `projects.status` from its own execution path). Neither the
      // notification nor the project-status reset may fire then: one would
      // double-notify the owner, the other would stomp a column somebody
      // else owns.
      if (result.changes > 0) {
        // Defect F-4 + §8.13 — see releaseProjectFromDeploying (projects.status
        // and services.status, one call). Runs BEFORE the listener: the
        // notification is best-effort fire-and-forget, while the stuck columns
        // are what actually lock the owner out of the panel's primary action.
        releaseProjectFromDeploying(db, job.projectId, job.id);
        try {
          onExpiredDeploy?.(payload.deploymentId, job.projectId);
        } catch {
          // Best-effort by contract (same as sendDeployNotification itself):
          // a broken listener must never break the sweep for other jobs.
        }
      }
    }
  }
  return expired.length;
}

export type JobHandler = (job: Job, heartbeat: () => void) => Promise<void>;

export interface WorkerController {
  /** Kick the worker to check the queue immediately (e.g. right after enqueue) */
  wake(): void;
  stop(): Promise<void>;
}

export interface WorkerOptions {
  /** Task П7 review: forwarded to every `sweepExpiredJobs` call this worker
   *  makes (startup + periodic) — see `ExpiredDeployListener`'s doc comment
   *  for why the listener is injected rather than imported here. */
  onExpiredDeploy?: ExpiredDeployListener;
}

/**
 * In-process worker loop. Claims jobs one at a time (per poll tick), renews
 * the lease on a heartbeat while the handler runs. Multiple jobs on
 * different servers run concurrently.
 */
export function startWorker(
  db: DbClient,
  handlers: Partial<Record<JobType, JobHandler>>,
  options: WorkerOptions = {},
): WorkerController {
  const { onExpiredDeploy } = options;
  let stopped = false;
  const running = new Set<Promise<void>>();
  let timer: NodeJS.Timeout | null = null;
  let sweepTimer: NodeJS.Timeout | null = null;

  const tick = () => {
    if (stopped) return;
    let job = claimNextJob(db);
    while (job) {
      const handler = handlers[job.type];
      if (!handler) {
        completeJob(db, job.id, `No handler for job type: ${job.type}`);
      } else {
        const currentJob = job;
        const startedAt = Date.now();
        const maxLeaseMs = maxLeaseMsFor(currentJob.type);
        // Renew the lease only up to the type's ceiling — a hung handler then
        // stops being kept alive and the sweep reclaims it (AUDIT T4.5).
        const beat = setInterval(() => {
          if (Date.now() - startedAt > maxLeaseMs) {
            clearInterval(beat);
            return;
          }
          renewLease(db, currentJob.id);
        }, HEARTBEAT_MS);
        const p = handler(currentJob, () => renewLease(db, currentJob.id))
          .then(() => completeJob(db, currentJob.id))
          .catch((err: unknown) => {
            completeJob(db, currentJob.id, err instanceof Error ? err.message : String(err));
          })
          .finally(() => {
            clearInterval(beat);
            running.delete(p);
            // A finished job may unblock the next one for the same server
            setImmediate(tick);
          });
        running.add(p);
      }
      job = claimNextJob(db);
    }
  };

  timer = setInterval(tick, POLL_MS);
  // Startup sweep + a periodic one so a lease that lapses mid-run (dead worker
  // or a handler past MAX_LEASE_MS) is reclaimed without a restart (AUDIT T4.5).
  sweepExpiredJobs(db, onExpiredDeploy);
  sweepTimer = setInterval(() => {
    if (!stopped) sweepExpiredJobs(db, onExpiredDeploy);
  }, SWEEP_INTERVAL_MS);
  setImmediate(tick);

  return {
    wake: () => setImmediate(tick),
    stop: async () => {
      stopped = true;
      if (timer) clearInterval(timer);
      if (sweepTimer) clearInterval(sweepTimer);
      await Promise.allSettled([...running]);
    },
  };
}
