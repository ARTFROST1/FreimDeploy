import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, projects, deployments, jobs, services } from '@fd/db';
import type { DbClient } from '@fd/db';
import {
  enqueueDeploy,
  claimNextJob,
  completeJob,
  sweepExpiredJobs,
  renewLease,
  cancelQueuedDeploy,
  startWorker,
} from '../job-queue.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

function createTestDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedProject(db: DbClient, serverId: string, projectId: string, name: string) {
  db.insert(servers)
    .values({ id: serverId, name: `srv-${serverId}`, host: '127.0.0.1', isLocal: true })
    .onConflictDoNothing()
    .run();
  db.insert(projects)
    .values({
      id: projectId,
      name,
      serverId,
      repoUrl: 'https://github.com/test/repo',
      kind: 'static',
      baseDir: `/srv/frostdeploy/${name}`,
      serviceName: `fd-${name}`,
    })
    .run();
}

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

describe('job queue', () => {
  let db: DbClient;

  beforeEach(() => {
    db = createTestDb();
    seedProject(db, 'srv1', 'proj1', 'site-one');
    seedProject(db, 'srv1', 'proj2', 'site-two');
    seedProject(db, 'srv2', 'proj3', 'site-three');
  });

  it('enqueues a deploy with a deployment row', () => {
    const result = enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv1',
      sha: SHA_A,
      commitMsg: 'feat: x',
      triggeredBy: 'manual',
      force: false,
    });
    expect(result.coalesced).toBe(false);

    const job = db.select().from(jobs).where(eq(jobs.id, result.jobId)).get();
    expect(job?.status).toBe('queued');
    expect(JSON.parse(job!.payload).deploymentId).toBe(result.deploymentId);
  });

  it('coalesces a second queued deploy for the same project', () => {
    const first = enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv1',
      sha: SHA_A,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    const second = enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv1',
      sha: SHA_B,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });

    expect(second.coalesced).toBe(true);
    expect(second.jobId).toBe(first.jobId);

    // Only one queued job, carrying the NEW sha
    const all = db.select().from(jobs).all();
    expect(all).toHaveLength(1);
    expect(JSON.parse(all[0]!.payload).sha).toBe(SHA_B);

    // First deployment row is cancelled, second is queued
    const firstDep = db
      .select()
      .from(deployments)
      .where(eq(deployments.id, first.deploymentId))
      .get();
    const secondDep = db
      .select()
      .from(deployments)
      .where(eq(deployments.id, second.deploymentId))
      .get();
    expect(firstDep?.status).toBe('cancelled');
    expect(secondDep?.status).toBe('queued');
  });

  it('never leaves more than one queued job for a project (coalesce invariant, T2.8)', () => {
    // The atomic enqueue must collapse a burst of pushes to a single queued
    // deploy carrying the newest sha — never two parallel jobs.
    const shas = [SHA_A, SHA_B, SHA_A, SHA_B, SHA_A];
    for (const sha of shas) {
      enqueueDeploy(db, {
        projectId: 'proj1',
        serverId: 'srv1',
        sha,
        commitMsg: null,
        triggeredBy: 'manual',
        force: false,
      });
    }

    const queuedJobs = db.select().from(jobs).where(eq(jobs.status, 'queued')).all();
    expect(queuedJobs).toHaveLength(1);
    expect(JSON.parse(queuedJobs[0]!.payload).sha).toBe(SHA_A); // last push wins

    // Exactly one queued deployment; the rest were cancelled by coalescing.
    const deps = db.select().from(deployments).all();
    expect(deps.filter((d) => d.status === 'queued')).toHaveLength(1);
    expect(deps.filter((d) => d.status === 'cancelled')).toHaveLength(shas.length - 1);
  });

  it('claims jobs FIFO and serializes per server', () => {
    enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv1',
      sha: SHA_A,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    enqueueDeploy(db, {
      projectId: 'proj2',
      serverId: 'srv1',
      sha: SHA_B,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    enqueueDeploy(db, {
      projectId: 'proj3',
      serverId: 'srv2',
      sha: SHA_A,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });

    const first = claimNextJob(db);
    expect(first?.projectId).toBe('proj1');

    // srv1 busy → proj2 must wait; srv2 free → proj3 claimable
    const second = claimNextJob(db);
    expect(second?.projectId).toBe('proj3');

    const third = claimNextJob(db);
    expect(third).toBeNull();

    // Completing the srv1 job unblocks proj2
    completeJob(db, first!.id);
    const fourth = claimNextJob(db);
    expect(fourth?.projectId).toBe('proj2');
  });

  it('running deploy does not block enqueueing a follow-up', () => {
    const first = enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv1',
      sha: SHA_A,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    const claimed = claimNextJob(db);
    expect(claimed?.id).toBe(first.jobId);

    const second = enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv1',
      sha: SHA_B,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    expect(second.coalesced).toBe(false);
    expect(second.jobId).not.toBe(first.jobId);
  });

  it('sweep fails jobs with expired leases and their deployments', () => {
    const result = enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv1',
      sha: SHA_A,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    const claimed = claimNextJob(db)!;

    // Simulate a dead worker: force the lease into the past
    db.run(
      sql`UPDATE jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ${claimed.id}`,
    );
    db.update(deployments)
      .set({ status: 'building' })
      .where(eq(deployments.id, result.deploymentId))
      .run();

    const swept = sweepExpiredJobs(db);
    expect(swept).toBe(1);

    const job = db.select().from(jobs).where(eq(jobs.id, claimed.id)).get();
    expect(job?.status).toBe('failed');

    const dep = db.select().from(deployments).where(eq(deployments.id, result.deploymentId)).get();
    expect(dep?.status).toBe('failed');
    expect(dep?.error).toMatch(/restarted/);
  });

  /**
   * Task П7 review (Medium): a deploy whose lease expired never runs
   * `handleDeployJob` in this process, so `worker-bootstrap.ts`'s normal
   * `notifyDeployOutcome` hook never fires for it — the sweep is the SECOND
   * place a deployment reaches a terminal status, and it must notify too
   * (docs/map/pipeline.md invariant 14). `sweepExpiredJobs` takes an
   * injected listener rather than importing notify-service.ts itself, so
   * this test only proves the CONTRACT (called once, with the right ids,
   * only when the row actually flipped) — the real listener is wired and
   * tested end-to-end in worker-bootstrap.test.ts.
   */
  it('sweep calls onExpiredDeploy with the deploymentId/projectId when it fails a deploy', () => {
    const result = enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv1',
      sha: SHA_A,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    const claimed = claimNextJob(db)!;
    db.run(
      sql`UPDATE jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ${claimed.id}`,
    );
    db.update(deployments)
      .set({ status: 'building' })
      .where(eq(deployments.id, result.deploymentId))
      .run();

    const onExpiredDeploy = vi.fn();
    const swept = sweepExpiredJobs(db, onExpiredDeploy);

    expect(swept).toBe(1);
    expect(onExpiredDeploy).toHaveBeenCalledTimes(1);
    expect(onExpiredDeploy).toHaveBeenCalledWith(result.deploymentId, 'proj1');
  });

  it('sweep does NOT call onExpiredDeploy when the deployment already reached a terminal status another way', () => {
    const result = enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv1',
      sha: SHA_A,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    const claimed = claimNextJob(db)!;
    db.run(
      sql`UPDATE jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ${claimed.id}`,
    );
    // Simulates a race: something else (e.g. a cancel) already moved the
    // deployment to a terminal status before the sweep got to it. The
    // deployments UPDATE's WHERE clause (status IN queued/building/deploying)
    // then matches zero rows — no double-notification for a row this sweep
    // did not actually touch.
    db.update(deployments)
      .set({ status: 'cancelled' })
      .where(eq(deployments.id, result.deploymentId))
      .run();

    const onExpiredDeploy = vi.fn();
    sweepExpiredJobs(db, onExpiredDeploy);

    expect(onExpiredDeploy).not.toHaveBeenCalled();
  });

  it('sweep never throws when the listener itself throws', () => {
    const result = enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv1',
      sha: SHA_A,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    const claimed = claimNextJob(db)!;
    db.run(
      sql`UPDATE jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ${claimed.id}`,
    );
    db.update(deployments)
      .set({ status: 'building' })
      .where(eq(deployments.id, result.deploymentId))
      .run();

    expect(() =>
      sweepExpiredJobs(db, () => {
        throw new Error('listener boom');
      }),
    ).not.toThrow();
  });

  it('renewLease pushes the lease forward so sweep spares the job', () => {
    enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv1',
      sha: SHA_A,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    const claimed = claimNextJob(db)!;
    renewLease(db, claimed.id);
    expect(sweepExpiredJobs(db)).toBe(0);
  });

  it('cancelQueuedDeploy cancels the queued job and its deployment row', () => {
    const { jobId, deploymentId } = enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv1',
      sha: SHA_A,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });

    expect(cancelQueuedDeploy(db, 'proj1', deploymentId)).toBe(true);

    const job = db.select().from(jobs).where(eq(jobs.id, jobId)).get();
    expect(job?.status).toBe('cancelled');
    expect(job?.finishedAt).toBeTruthy();

    const dep = db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('cancelled');
    expect(dep?.finishedAt).toBeTruthy();
  });

  it('cancelQueuedDeploy returns false (no throw) when the queued job payload is malformed JSON (M1)', () => {
    const { deploymentId } = enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv1',
      sha: SHA_A,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });

    // Corrupt the payload directly — a malformed row must degrade to "no
    // match" rather than 500ing a user-facing cancel request.
    db.run(sql`UPDATE jobs SET payload = 'not json' WHERE project_id = 'proj1'`);

    expect(() => cancelQueuedDeploy(db, 'proj1', deploymentId)).not.toThrow();
    expect(cancelQueuedDeploy(db, 'proj1', deploymentId)).toBe(false);

    // Untouched: still queued with its corrupted payload.
    const job = db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, 'deploy'), eq(jobs.projectId, 'proj1')))
      .get();
    expect(job?.status).toBe('queued');
  });

  it('cancelQueuedDeploy returns false when no queued job matches the deploymentId', () => {
    expect(cancelQueuedDeploy(db, 'proj1', 'unknown-deployment')).toBe(false);
  });
});

/**
 * Task П2 (queue reconcile): orphaned 'running' jobs — the control plane
 * restarted mid-deploy and left a job whose lease already lapsed — must be
 * reconciled on BOOT, not only on the next periodic sweep tick
 * (SWEEP_INTERVAL_MS later). `startWorker` already calls `sweepExpiredJobs`
 * synchronously (review F6: NOT "before any timer is armed" — the poll
 * `setInterval(tick, POLL_MS)` is registered first; `sweepExpiredJobs` runs
 * right after that, still BEFORE the separate sweep `setInterval` and
 * before either timer's delay has had a chance to elapse and actually
 * fire). This was true before this task, but nothing exercised it: every
 * existing test called `sweepExpiredJobs` directly rather than through
 * `startWorker`. This test proves the boot-time call specifically, by
 * asserting reconciliation happened with no `await`/timer tick between
 * `startWorker(...)` returning and the assertion.
 */
describe('startWorker — boot sweep', () => {
  let db: DbClient;

  beforeEach(() => {
    db = createTestDb();
    seedProject(db, 'srv1', 'proj1', 'site-one');
  });

  it('reconciles an orphaned running job immediately on boot, not just on the next periodic tick', async () => {
    const { jobId, deploymentId } = enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv1',
      sha: SHA_A,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    const claimed = claimNextJob(db)!;
    expect(claimed.id).toBe(jobId);

    // Simulate a dead worker: the control plane restarted while this job was
    // 'running' and its lease had already lapsed.
    db.run(sql`UPDATE jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ${jobId}`);
    db.update(deployments)
      .set({ status: 'building' })
      .where(eq(deployments.id, deploymentId))
      .run();

    const controller = startWorker(db, {});
    try {
      // No await, no fake-timer advance: sweepExpiredJobs runs SYNCHRONOUSLY
      // inside startWorker(), before either timer's delay has elapsed (the
      // poll timer is registered slightly earlier, but registering an
      // interval is not the same as it having fired yet). If reconciliation
      // only happened on the periodic tick, these rows would still read
      // 'running'/'building' right here.
      const job = db.select().from(jobs).where(eq(jobs.id, jobId)).get();
      expect(job?.status).toBe('failed');

      const dep = db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
      expect(dep?.status).toBe('failed');
      expect(dep?.error).toMatch(/restarted/);
    } finally {
      await controller.stop();
    }
  });
});

/**
 * Defect F-4 (живой прогон QA): control plane перезапустился посреди деплоя.
 * `sweepExpiredJobs` компенсировала только `jobs` и `deployments`, а
 * `projects.status` оставался `'deploying'` НАВСЕГДА — шапка проекта в панели
 * держала «Пересобрать»/«Задеплоить последний» выключенными до тех пор, пока
 * какой-нибудь другой деплой случайно не перекрасит колонку.
 *
 * Sweep обязан вернуть колонку в `'error'` — ровно то, что пишет сам пайплайн
 * в своей ветке отказа (`deploy-pipeline.ts`'s `fail`), — но только когда
 * ИМЕННО ЭТОТ вызов реально перевёл строку деплоя в `failed` (та же
 * `result.changes > 0`-калитка, что уже стережёт нотификацию) и только если у
 * проекта не крутится ДРУГОЙ деплой.
 */
describe('sweepExpiredJobs — projects.status (F-4)', () => {
  let db: DbClient;

  beforeEach(() => {
    db = createTestDb();
    seedProject(db, 'srv1', 'proj1', 'site-one');
  });

  /** Ставит деплой, забирает его воркером и роняет lease — «мёртвый воркер». */
  function orphanRunningDeploy(projectId = 'proj1', serverId = 'srv1') {
    const { jobId, deploymentId } = enqueueDeploy(db, {
      projectId,
      serverId,
      sha: SHA_A,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    claimNextJob(db);
    db.run(sql`UPDATE jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ${jobId}`);
    db.update(deployments)
      .set({ status: 'building' })
      .where(eq(deployments.id, deploymentId))
      .run();
    db.update(projects).set({ status: 'deploying' }).where(eq(projects.id, projectId)).run();
    return { jobId, deploymentId };
  }

  const projectStatus = (id = 'proj1') =>
    db.select().from(projects).where(eq(projects.id, id)).get()?.status;

  it('возвращает проект из deploying в error, когда сама уронила строку деплоя', () => {
    orphanRunningDeploy();

    expect(sweepExpiredJobs(db)).toBe(1);

    expect(projectStatus()).toBe('error');
  });

  it('не трогает projects.status, если строка деплоя уже терминальна (changes === 0)', () => {
    const { deploymentId } = orphanRunningDeploy();
    // Пайплайн успел дописать свой терминальный статус до смерти процесса —
    // и там же вернул проект в 'active'. Sweep не должен это перекрашивать.
    db.update(deployments).set({ status: 'success' }).where(eq(deployments.id, deploymentId)).run();
    db.update(projects).set({ status: 'active' }).where(eq(projects.id, 'proj1')).run();

    sweepExpiredJobs(db);

    expect(projectStatus()).toBe('active');
  });

  it('не перекрашивает проект, у которого статус уже не deploying', () => {
    orphanRunningDeploy();
    db.update(projects).set({ status: 'stopped' }).where(eq(projects.id, 'proj1')).run();

    sweepExpiredJobs(db);

    expect(projectStatus()).toBe('stopped');
  });

  it('не затирает БОЛЕЕ СВЕЖИЙ идущий деплой того же проекта', () => {
    const { jobId: staleJobId } = orphanRunningDeploy();
    db.insert(servers)
      .values({ id: 'srv2', name: 'srv-srv2', host: '127.0.0.2', isLocal: true })
      .onConflictDoNothing()
      .run();
    // Второй деплой того же проекта уже запущен (jobs.server_id мог смениться —
    // сериализация очереди идёт по серверу, не по проекту). Его 'deploying'
    // трогать нельзя: он живой, и это его колонка.
    const fresh = enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv2',
      sha: SHA_B,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    db.update(jobs)
      .set({ status: 'running', leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(jobs.id, fresh.jobId))
      .run();

    sweepExpiredJobs(db);

    // Осиротевшая половина всё равно скомпенсирована...
    expect(db.select().from(jobs).where(eq(jobs.id, staleJobId)).get()?.status).toBe('failed');
    // ...но колонка проекта осталась за живым деплоем.
    expect(projectStatus()).toBe('deploying');
  });

  it('boot-sweep внутри startWorker чинит projects.status синхронно', async () => {
    orphanRunningDeploy();

    const controller = startWorker(db, {});
    try {
      expect(projectStatus()).toBe('error');
    } finally {
      await controller.stop();
    }
  });
});

/**
 * §8.13 — ЧЕТВЁРТАЯ колонка мёртвого воркера: строки `services`.
 *
 * `ensureServiceRow` (`server/src/pipeline/deploy-pipeline.ts`) переводит в
 * `'deploying'` КАЖДУЮ строку сервиса проекта в начале мультисервисного деплоя,
 * и возвращает их в `'active'`/`'created'`/`'error'` только собственный путь
 * исполнения пайплайна. Рестарт панели посреди деплоя убивает этот путь: джоб,
 * строка деплоя и колонка проекта компенсируются (F-4), а карточки сервисов
 * остаются «деплоится» навсегда — до следующего УСПЕШНОГО деплоя. Кнопки это не
 * блокирует, но панель врёт.
 *
 * Компенсация висит на той же калитке `result.changes > 0` и на той же
 * `notExists`-проверке чужого живого деплоя, что и `projects.status`
 * (инвариант 15: точка компенсации ОДНА, отдельного прохода по таблице нет).
 * Целевой статус — `'error'`, зеркально ветке отказа пайплайна.
 */
describe('sweepExpiredJobs — services.status (§8.13)', () => {
  let db: DbClient;

  beforeEach(() => {
    db = createTestDb();
    seedProject(db, 'srv1', 'proj1', 'site-one');
  });

  function addService(name: string, status: 'deploying' | 'active' | 'stopped', id = name) {
    db.insert(services)
      .values({
        id,
        projectId: 'proj1',
        serverId: 'srv1',
        name,
        runtime: 'node',
        serviceName: `fd-site-one-${name}`,
        status,
      })
      .run();
  }

  const serviceStatus = (id: string) =>
    db.select().from(services).where(eq(services.id, id)).get()?.status;

  function orphanRunningDeploy(projectId = 'proj1', serverId = 'srv1') {
    const { jobId, deploymentId } = enqueueDeploy(db, {
      projectId,
      serverId,
      sha: SHA_A,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    claimNextJob(db);
    db.run(sql`UPDATE jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ${jobId}`);
    db.update(deployments)
      .set({ status: 'building' })
      .where(eq(deployments.id, deploymentId))
      .run();
    db.update(projects).set({ status: 'deploying' }).where(eq(projects.id, projectId)).run();
    return { jobId, deploymentId };
  }

  it('возвращает строки сервисов из deploying в error вместе с проектом', () => {
    addService('web', 'deploying');
    addService('bot', 'deploying');
    orphanRunningDeploy();

    expect(sweepExpiredJobs(db)).toBe(1);

    expect(serviceStatus('web')).toBe('error');
    expect(serviceStatus('bot')).toBe('error');
  });

  it('не трогает сервисы, которые в deploying не уходили', () => {
    addService('web', 'deploying');
    addService('idle', 'stopped');
    orphanRunningDeploy();

    sweepExpiredJobs(db);

    expect(serviceStatus('web')).toBe('error');
    expect(serviceStatus('idle')).toBe('stopped');
  });

  it('не трогает сервисы, если строка деплоя уже терминальна (changes === 0)', () => {
    addService('web', 'deploying');
    const { deploymentId } = orphanRunningDeploy();
    // Пайплайн дописал свой терминальный статус до смерти процесса — значит
    // прошёл и через собственный сброс строк сервисов.
    db.update(deployments).set({ status: 'success' }).where(eq(deployments.id, deploymentId)).run();
    db.update(services).set({ status: 'active' }).where(eq(services.id, 'web')).run();

    sweepExpiredJobs(db);

    expect(serviceStatus('web')).toBe('active');
  });

  it('не затирает сервисы БОЛЕЕ СВЕЖЕГО идущего деплоя того же проекта', () => {
    addService('web', 'deploying');
    orphanRunningDeploy();
    db.insert(servers)
      .values({ id: 'srv2', name: 'srv-srv2', host: '127.0.0.2', isLocal: true })
      .onConflictDoNothing()
      .run();
    const fresh = enqueueDeploy(db, {
      projectId: 'proj1',
      serverId: 'srv2',
      sha: SHA_B,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    db.update(jobs)
      .set({ status: 'running', leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(jobs.id, fresh.jobId))
      .run();

    sweepExpiredJobs(db);

    // 'deploying' здесь принадлежит ЖИВОМУ деплою — та же калитка, что у
    // projects.status.
    expect(serviceStatus('web')).toBe('deploying');
  });

  it('не трогает сервисы ЧУЖОГО проекта', () => {
    addService('web', 'deploying');
    seedProject(db, 'srv1', 'proj2', 'site-two');
    db.insert(services)
      .values({
        id: 'other',
        projectId: 'proj2',
        serverId: 'srv1',
        name: 'web',
        runtime: 'node',
        serviceName: 'fd-site-two-web',
        status: 'deploying',
      })
      .run();
    orphanRunningDeploy();

    sweepExpiredJobs(db);

    expect(serviceStatus('web')).toBe('error');
    expect(serviceStatus('other')).toBe('deploying');
  });
});
