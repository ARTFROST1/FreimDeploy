import { Hono, type Context } from 'hono';
import { z } from 'zod/v3';
import { zValidator } from '../lib/validator.js';
import { eq, and, inArray, desc } from 'drizzle-orm';
import { deployments } from '@fd/db';
import type { DbClient } from '@fd/db';
import { triggerDeploySchema } from '@fd/shared';
import { getProject } from '../services/project-service.js';
import {
  getDeploymentsByProject,
  getDeploymentById,
  resolveLatestCommit,
} from '../services/deploy-service.js';
import { GitHubAuthError, GITHUB_AUTH_MESSAGE } from '../services/git-service.js';
import { enqueueDeploy, cancelQueuedDeploy } from '../queue/job-queue.js';
import { isRegistered, requestCancel } from '../queue/cancel-registry.js';
import type { WorkerRuntime } from '../queue/worker-bootstrap.js';
import { createDeployStream, type SSEEvent } from '../lib/sse.js';
import { readDeployLog, appendDeployLog } from '../pipeline/deploy-logs.js';
import { requirePermission, requireUser } from '../middleware/permissions.js';
import { recordAudit, AUDIT_EVENTS } from '../services/audit-service.js';
import { getClientIp } from '../middleware/ip-whitelist.js';

type Env = { Variables: { db: DbClient } };

const TERMINAL_STATUSES = new Set(['success', 'failed', 'cancelled']);

export function terminalEvent(row: { status: string; error: string | null }): SSEEvent {
  if (row.status === 'success') {
    return { type: 'complete', message: 'Deploy finished', timestamp: new Date().toISOString() };
  }
  // A cancelled deploy is not a failure: a reconnecting/history console must
  // not render it as an error (the deploy-cancel feature's server-side half —
  // the pipeline already emits this same shape live, deploy-pipeline.ts:1803).
  if (row.status === 'cancelled') {
    return {
      type: 'status',
      status: 'cancelled',
      message: 'Деплой отменён',
      timestamp: new Date().toISOString(),
    };
  }
  return {
    type: 'error',
    error: row.error ?? `Deploy ${row.status}`,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Live-tail a deploy until its terminal event, then resolve. Closes the SSE
 * hang race (AUDIT T2.9): the deploy can finish in the window between the
 * caller's status check and the subscribe below, so after subscribing we
 * re-read the status via `readStatus`; if it already reached a terminal state
 * we emit the terminal event ourselves instead of waiting for a bus event that
 * will never come. Pure of Hono/DB specifics so it's unit-testable.
 */
export async function tailUntilTerminal(opts: {
  subscribe: (projectId: string, cb: (event: SSEEvent) => void) => () => void;
  readStatus: () => { status: string; error: string | null } | undefined;
  projectId: string;
  /** This stream's own deploy — used to drop a bus event that explicitly
   * names a DIFFERENT deployment (I2). */
  deploymentId: string;
  send: (event: SSEEvent) => Promise<void>;
}): Promise<void> {
  const { subscribe, readStatus, projectId, deploymentId, send } = opts;
  await new Promise<void>((resolve) => {
    let settled = false;
    let unsubscribe = () => {};
    const finish = () => {
      if (settled) return;
      settled = true;
      unsubscribe();
      resolve();
    };
    unsubscribe = subscribe(projectId, (event) => {
      // §3.9. Шина project-scoped (у очереди нет канала на деплой), поэтому
      // поток, привязанный к ОДНОМУ деплою, получает события ВСЕХ деплоев
      // проекта. Раньше фильтр смотрел только на `status` (раунд ревью I2
      // отмены деплоя) — и этого не хватало ровно в том случае, ради которого
      // он заводился: консоль очередного, ещё не начавшегося деплоя
      // (`selectStreamTarget` берёт самый новый активный, то есть его)
      // получала `complete`/`error` ПАРАЛЛЕЛЬНОГО живого деплоя, закрывалась
      // на нём и оставляла свой деплой на осиротевшем сокете. Теперь
      // `deploymentId` несут ВСЕ эмиты пайплайна (`emit` в
      // `deploy-pipeline.ts` проставляет его централизованно), и фильтр
      // применяется к событию любого типа.
      //
      // Событие БЕЗ поля по-прежнему проходит — фильтр намеренно fail-open:
      // так консоль guest-деплоя (ветка похоронена, но жива) и любой источник
      // вне пайплайна не ослепнут молча.
      if (event.deploymentId && event.deploymentId !== deploymentId) return;

      void send(event).catch(finish);
      const isCancelled = event.type === 'status' && event.status === 'cancelled';
      if (event.type === 'complete' || event.type === 'error' || isCancelled) finish();
    });

    // Post-subscribe recheck closes the race window.
    const latest = readStatus();
    if (latest && TERMINAL_STATUSES.has(latest.status)) {
      void send(terminalEvent(latest)).catch(() => {});
      finish();
    }
  });
}

const ACTIVE_STATUSES = ['queued', 'building', 'deploying'] as const;

/**
 * The deploy a reconnecting console should watch: the one still in flight, or
 * failing that the most recent one whatever its outcome.
 *
 * Only in-flight deploys used to qualify, so a deploy that died in milliseconds
 * — a missing directory, a read-only path — was already terminal by the time
 * the browser opened the stream. The route answered 404, the console sat on
 * "building" over an empty log indefinitely, and the actual error was only
 * visible by navigating into the deploy history and back. Streaming the last
 * deploy instead replays its log and closes on its terminal event.
 */
export function selectStreamTarget(db: DbClient, projectId: string) {
  const active = db
    .select()
    .from(deployments)
    .where(
      and(eq(deployments.projectId, projectId), inArray(deployments.status, [...ACTIVE_STATUSES])),
    )
    .orderBy(desc(deployments.createdAt))
    .get();
  if (active) return active;

  return db
    .select()
    .from(deployments)
    .where(eq(deployments.projectId, projectId))
    .orderBy(desc(deployments.createdAt))
    .get();
}

/**
 * SSE model V2:
 * - durable history lives in deployment_logs (DB) — replayed on connect;
 * - live events stream through the worker's in-process event bus;
 * - a control-plane restart no longer loses streams: clients reconnect and
 *   replay from the DB, stuck jobs are failed by the lease sweep.
 */
export function createDeploysRouter(runtime: WorkerRuntime) {
  const app = new Hono<Env>();

  const readStatus = (db: DbClient, deploymentId: string) =>
    db
      .select({ status: deployments.status, error: deployments.error })
      .from(deployments)
      .where(eq(deployments.id, deploymentId))
      .get();

  // Lean existence+ownership+status check for the cancel route: unlike
  // getDeploymentById this does NOT join deployment_logs (M6) — cancel only
  // needs to branch on status, not render a log the response never returns.
  const readCancelTarget = (db: DbClient, projectId: string, deploymentId: string) =>
    db
      .select({ status: deployments.status })
      .from(deployments)
      .where(and(eq(deployments.id, deploymentId), eq(deployments.projectId, projectId)))
      .get();

  function streamDeploy(c: never, db: DbClient, projectId: string, deploymentId: string) {
    return createDeployStream(c, async (send) => {
      // Replay history from the DB first
      const history = readDeployLog(db, deploymentId);
      for (const line of history) {
        await send({ type: 'log', message: line, timestamp: new Date().toISOString() });
      }

      const row = readStatus(db, deploymentId);
      if (row && TERMINAL_STATUSES.has(row.status)) {
        await send(terminalEvent(row));
        return;
      }

      await tailUntilTerminal({
        subscribe: (pid, cb) => runtime.bus.subscribe(pid, cb),
        readStatus: () => readStatus(db, deploymentId),
        projectId,
        deploymentId,
        send,
      });
    });
  }

  // POST /:id/deploy — enqueue and stream
  app.post(
    '/:id/deploy',
    requirePermission('deploy'),
    zValidator('json', triggerDeploySchema),
    async (c) => {
      const db = c.get('db');
      const { sha: inputSha, force } = c.req.valid('json');

      const project = getProject(db, c.req.param('id'));
      if (!project) {
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
          404,
        );
      }

      let sha = inputSha;
      let commitMsg: string | null = null;
      if (!sha) {
        try {
          const latest = await resolveLatestCommit(db, project);
          sha = latest.sha;
          commitMsg = latest.message;
        } catch (err) {
          // Only the empty-repo case is a genuine 400 (bad request: nothing to
          // deploy).
          if (err instanceof Error && err.message === 'No commits found in repository') {
            return c.json(
              { success: false, error: { code: 'BAD_REQUEST', message: err.message } },
              400,
            );
          }
          // QA И-11: отказ GitHub по кредам — не «панель сломалась». Раньше он
          // улетал в общий 500, и владелец на кнопке «Задеплоить последний»
          // видел «нет связи с сервером», хотя связь была, а недействителен был
          // токен. Тот же конверт 502/GITHUB_AUTH, что у `GET /:id/branches` и
          // `/:id/commits` (F-11) и у редеплоя из портала, — единственный
          // ответ панели на «GitHub нас не пустил», одинаковый во всех точках.
          if (err instanceof GitHubAuthError) {
            return c.json(
              { success: false, error: { code: 'GITHUB_AUTH', message: GITHUB_AUTH_MESSAGE } },
              502,
            );
          }
          // Всё остальное (сеть, 5xx GitHub, отказ расшифровки) по-прежнему
          // перебрасывается: глобальный обработчик классифицирует его как 500,
          // применяет прод-формулировки и вычищает секреты.
          throw err;
        }
      }

      const { deploymentId } = enqueueDeploy(db, {
        projectId: project.id,
        serverId: project.serverId,
        sha,
        commitMsg,
        triggeredBy: 'manual',
        force: force ?? false,
      });
      runtime.controller.wake();

      const me = requireUser(c);
      recordAudit(db, {
        event: AUDIT_EVENTS.deployTriggered,
        userId: me.id,
        username: me.username,
        ip: getClientIp(c),
        details: { projectId: project.id, project: project.name, sha, deploymentId },
      });

      /**
       * Какой именно деплой мы только что запустили (QA F-41).
       *
       * Ответ — SSE-поток, и id в теле не передать: клиент тело не читает вовсе
       * (события ему приходят отдельным подключением). Заголовок доступен на
       * Response сразу, без чтения тела, — этого хватает, чтобы панель открыла
       * страницу ИМЕННО этого деплоя, а не «последнего активного», кем бы он ни
       * оказался к моменту перехода.
       */
      c.header('X-Deployment-Id', deploymentId);

      return streamDeploy(c as never, db, project.id, deploymentId);
    },
  );

  /**
   * §3.9. Какой деплой слушать — теперь может сказать КЛИЕНТ. Без параметра
   * поведение прежнее: `selectStreamTarget` берёт самый новый активный деплой
   * («Живой деплой», псевдо-адрес `deploys/current`).
   *
   * Параметр нужен странице КОНКРЕТНОГО деплоя: она тоже живая (QA F-41), и
   * пока рядом идёт другой деплой того же проекта, «самый новый активный» —
   * не тот деплой, который открыт. Панель показывала бы чужой лог под своим
   * номером и закрывалась бы на чужом терминальном событии. Фильтр по
   * `deploymentId` внутри `tailUntilTerminal` закрывает вторую половину той же
   * гонки — ту, где поток выбран верно, а по шине приезжает чужое.
   *
   * Чужой деплой по id не отдаётся: строка ищется парой (id, projectId), как
   * и в маршруте отмены, — id сам по себе доступа мимо проекта не даёт.
   */
  const streamQuerySchema = z.object({ deploymentId: z.string().min(1).max(64).optional() });

  // GET /:id/deploy/stream — reconnect to a deploy (named, or the latest active)
  app.get(
    '/:id/deploy/stream',
    requirePermission('view'),
    zValidator('query', streamQuerySchema),
    (c) => {
      const db = c.get('db');
      const project = getProject(db, c.req.param('id'));
      if (!project) {
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
          404,
        );
      }

      const { deploymentId: wanted } = c.req.valid('query');
      if (wanted) {
        const named = db
          .select({ id: deployments.id })
          .from(deployments)
          .where(and(eq(deployments.id, wanted), eq(deployments.projectId, project.id)))
          .get();
        if (!named) {
          return c.json(
            { success: false, error: { code: 'NOT_FOUND', message: 'Deployment not found' } },
            404,
          );
        }
        return streamDeploy(c as never, db, project.id, named.id);
      }

      const target = selectStreamTarget(db, project.id);

      if (!target) {
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'No deploys yet' } },
          404,
        );
      }

      return streamDeploy(c as never, db, project.id, target.id);
    },
  );

  const deploymentsQuerySchema = z.object({
    page: z.coerce.number().int().min(1).default(1),
    perPage: z.coerce.number().int().min(1).max(100).default(20),
  });

  // GET /:id/deployments — history (paginated)
  app.get(
    '/:id/deployments',
    requirePermission('view'),
    zValidator('query', deploymentsQuerySchema),
    (c) => {
      const db = c.get('db');
      const { page, perPage } = c.req.valid('query');
      const result = getDeploymentsByProject(db, c.req.param('id'), page, perPage);
      return c.json({ success: true, data: result });
    },
  );

  // GET /:id/deployments/:deployId — details with logs
  app.get('/:id/deployments/:deployId', requirePermission('view'), (c) => {
    const db = c.get('db');
    const deployment = getDeploymentById(db, c.req.param('id'), c.req.param('deployId'));
    if (!deployment) {
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Deployment not found' } },
        404,
      );
    }
    return c.json({ success: true, data: deployment });
  });

  // POST /:id/deployments/:deployId/cancel
  app.post('/:id/deployments/:deployId/cancel', requirePermission('deploy'), (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    const deployId = c.req.param('deployId');

    const deployment = readCancelTarget(db, projectId, deployId);
    if (!deployment) {
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Деплой не найден' } },
        404,
      );
    }

    if (deployment.status === 'queued') {
      if (cancelQueuedDeploy(db, projectId, deployId)) {
        // I1: a running deploy's cancellation reaches a live SSE console via
        // the bus (the pipeline emits this exact shape — deploy-pipeline.ts
        // :1803), but a QUEUED cancel only ever touched the DB. A console
        // subscribed to /deploy/stream via tailUntilTerminal has no DB poll
        // covering it — it waits on bus events only — so without this emit
        // it would spin on "queued" forever even though the row is already
        // terminal. Mirror the pipeline's shape exactly.
        appendDeployLog(db, deployId, 1, 'Деплой отменён (из очереди)');
        runtime.bus.emit(projectId, {
          type: 'status',
          status: 'cancelled',
          message: 'Деплой отменён',
          timestamp: new Date().toISOString(),
          // I2: this emit is project-scoped (the bus has no per-deploy
          // channel), so a console pinned to a DIFFERENT, still-running
          // deploy in the same project also receives it. Naming the
          // deployment here is what lets tailUntilTerminal tell "my deploy
          // was cancelled" apart from "some other queued deploy in my
          // project was cancelled" and ignore the latter.
          deploymentId: deployId,
        });
        auditCancel(c, db, projectId, deployId, 'queued');
        return c.json({ success: true, data: { cancelled: true } });
      }
      // The job was claimed by the worker in the window between our read
      // above and the transaction inside cancelQueuedDeploy — it's no longer
      // queued. Fall through to the running-deploy path below rather than
      // reporting a cancellation that didn't happen.
    }

    if (
      deployment.status === 'queued' ||
      deployment.status === 'building' ||
      deployment.status === 'deploying'
    ) {
      if (requestCancel(deployId)) {
        auditCancel(c, db, projectId, deployId, deployment.status);
        return c.json({ success: true, data: { cancelling: true } }, 202);
      }
      // requestCancel says "no" for two unrelated reasons, and only one of them
      // is "too late" (final review, I1). Registered-but-uncancellable really is
      // past the point of no return. NOT registered means nobody in this
      // process is running it: a guest deploy (handleGuestDeployJob returns
      // before registerDeploy, so guest deploys are not cancellable at all), or
      // a row left reading 'building' by a panel restart that took the registry
      // with it. Claiming "уже активируется" there was a lie — the guest build
      // may still be running, and the orphan never reached activation.
      if (isRegistered(deployId)) {
        return c.json(
          {
            success: false,
            error: { code: 'TOO_LATE', message: 'Уже активируется — отменять поздно' },
          },
          409,
        );
      }
      return c.json(
        {
          success: false,
          error: {
            code: 'NOT_RUNNING',
            message: 'Этот деплой нельзя отменить — панель им не управляет',
          },
        },
        409,
      );
    }

    return c.json(
      { success: false, error: { code: 'NOT_RUNNING', message: 'Деплой уже завершён' } },
      409,
    );
  });

  /**
   * One entry per ACCEPTED cancellation (review SPEC-1). Only the accepted
   * ones: a refused cancel ("too late", "not running") changed nothing, and a
   * trail full of no-ops is a trail nobody reads.
   */
  function auditCancel(
    c: Context<Env>,
    db: DbClient,
    projectId: string,
    deployId: string,
    fromStatus: string,
  ): void {
    const me = requireUser(c);
    recordAudit(db, {
      event: AUDIT_EVENTS.deployCancelled,
      userId: me.id,
      username: me.username,
      ip: getClientIp(c),
      details: { projectId, deploymentId: deployId, fromStatus },
    });
  }

  const rollbackParamsSchema = z.object({
    id: z.string().min(1),
    sha: z
      .string()
      .length(40)
      .regex(/^[0-9a-f]+$/),
  });

  // POST /:id/rollback/:sha
  app.post(
    '/:id/rollback/:sha',
    requirePermission('deploy'),
    zValidator('param', rollbackParamsSchema),
    (c) => {
      const db = c.get('db');
      const { id: projectId, sha } = c.req.valid('param');

      const project = getProject(db, projectId);
      if (!project) {
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
          404,
        );
      }

      const successfulDeploy = db
        .select({ id: deployments.id })
        .from(deployments)
        .where(
          and(
            eq(deployments.projectId, projectId),
            eq(deployments.commitSha, sha),
            eq(deployments.status, 'success'),
          ),
        )
        .get();

      if (!successfulDeploy) {
        return c.json(
          {
            success: false,
            error: { code: 'BAD_REQUEST', message: 'SHA not found in successful deployments' },
          },
          400,
        );
      }

      const { deploymentId } = enqueueDeploy(db, {
        projectId,
        serverId: project.serverId,
        sha,
        commitMsg: null,
        triggeredBy: 'rollback',
        force: true,
      });
      runtime.controller.wake();

      // A rollback is a deploy of OLD code over what is live now — arguably the
      // deploy most worth having in the trail, and the one the first cut missed
      // (review SPEC-1). Same event name as a normal deploy so a filter on
      // `deploy.triggered` shows every way code reached a server; `via` says
      // which one.
      const me = requireUser(c);
      recordAudit(db, {
        event: AUDIT_EVENTS.deployTriggered,
        userId: me.id,
        username: me.username,
        ip: getClientIp(c),
        details: {
          projectId,
          project: project.name,
          sha: sha.slice(0, 12),
          deploymentId,
          via: 'rollback',
        },
      });

      // Откат — такой же деплой, и панель так же должна открыть его страницу
      // (QA F-41). Здесь ответ обычный JSON, заголовок не нужен.
      return c.json({ success: true, data: { message: 'Rollback started', deploymentId } });
    },
  );

  return app;
}
