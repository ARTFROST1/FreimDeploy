import { describe, it, expect, vi, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, projects, deployments, jobs } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Job } from '@fd/shared';
import { notifyDeployOutcome, initWorker } from '../worker-bootstrap.js';
import { enqueueDeploy, claimNextJob } from '../job-queue.js';
import {
  setEncryptedSetting,
  setSetting as setPlainSetting,
} from '../../services/settings-service.js';
import {
  TELEGRAM_TOKEN_SETTING_KEY,
  TELEGRAM_CHAT_ID_SETTING_KEY,
  NOTIFY_ON_SUCCESS_SETTING_KEY,
} from '../../services/notify-service.js';

/**
 * Task П7 — the notification hook wired onto the `deploy` job handler in
 * `initWorker` (worker-bootstrap.ts). This exercises `notifyDeployOutcome`
 * directly rather than the full `startWorker` loop: the hook's whole job is
 * to read back whatever terminal status `handleDeployJob` already wrote to
 * the `deployments` row and hand it to `sendDeployNotification` — it does
 * not care HOW that status got there, so a real deploy pipeline run is not
 * needed to test it.
 */

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

const SHA = 'a'.repeat(40);

function seedDeployJob(
  db: DbClient,
  projectName = 'les-mubles',
): { job: Job; deploymentId: string } {
  db.insert(servers)
    .values({ id: 'srv1', name: 'srv1', host: '127.0.0.1', isLocal: true })
    .onConflictDoNothing()
    .run();
  db.insert(projects)
    .values({
      id: 'proj1',
      name: projectName,
      serverId: 'srv1',
      repoUrl: 'https://github.com/test/repo',
      kind: 'static',
      baseDir: '/srv/frostdeploy/proj1',
      serviceName: 'fd-proj1',
    })
    .run();
  const { jobId, deploymentId } = enqueueDeploy(db, {
    projectId: 'proj1',
    serverId: 'srv1',
    sha: SHA,
    commitMsg: null,
    triggeredBy: 'manual',
    force: false,
  });
  const job = db.select().from(jobs).where(eq(jobs.id, jobId)).get()!;
  return { job, deploymentId };
}

function configureTelegram(db: DbClient) {
  setEncryptedSetting(db, TELEGRAM_TOKEN_SETTING_KEY, '123:ABC');
  setPlainSetting(db, TELEGRAM_CHAT_ID_SETTING_KEY, '999');
}

type FetchMock = (url: string | URL, init?: RequestInit) => Promise<Response>;

describe('notifyDeployOutcome', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    vi.stubGlobal(
      'fetch',
      vi.fn<FetchMock>(async () => new Response('{}', { status: 200 })),
    );
  });

  it('sends on a failed terminal status, using the project name and error from the row', async () => {
    const { job, deploymentId } = seedDeployJob(db, 'les-mubles');
    configureTelegram(db);
    db.update(deployments)
      .set({ status: 'failed', error: 'build failed: exit 1', durationMs: 4200 })
      .where(eq(deployments.id, deploymentId))
      .run();

    await notifyDeployOutcome(db, job);

    const fetchMock = vi.mocked(fetch);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toContain('sendMessage');
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.text).toContain('les-mubles');
    expect(body.text).toContain('build failed');
  });

  it('does not send on a success terminal status while the success flag is off (default)', async () => {
    const { job, deploymentId } = seedDeployJob(db);
    configureTelegram(db);
    db.update(deployments)
      .set({ status: 'success', durationMs: 1000 })
      .where(eq(deployments.id, deploymentId))
      .run();

    await notifyDeployOutcome(db, job);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sends on success once the flag is turned on', async () => {
    const { job, deploymentId } = seedDeployJob(db);
    configureTelegram(db);
    setPlainSetting(db, NOTIFY_ON_SUCCESS_SETTING_KEY, 'true');
    db.update(deployments)
      .set({ status: 'success', durationMs: 1000 })
      .where(eq(deployments.id, deploymentId))
      .run();

    await notifyDeployOutcome(db, job);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('never sends for a cancelled terminal status', async () => {
    const { job, deploymentId } = seedDeployJob(db);
    configureTelegram(db);
    setPlainSetting(db, NOTIFY_ON_SUCCESS_SETTING_KEY, 'true');
    db.update(deployments)
      .set({ status: 'cancelled', durationMs: 500 })
      .where(eq(deployments.id, deploymentId))
      .run();

    await notifyDeployOutcome(db, job);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does nothing for a still-non-terminal status (handler threw before writing one)', async () => {
    const { job } = seedDeployJob(db);
    configureTelegram(db);
    setPlainSetting(db, NOTIFY_ON_SUCCESS_SETTING_KEY, 'true');
    // deployment row is still 'queued' — enqueueDeploy's default.

    await notifyDeployOutcome(db, job);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never throws, even when the deployment row is gone', async () => {
    const { job } = seedDeployJob(db);
    db.delete(deployments).where(eq(deployments.projectId, 'proj1')).run();

    await expect(notifyDeployOutcome(db, job)).resolves.toBeUndefined();
  });

  it('never throws on a malformed job payload', async () => {
    const badJob: Job = {
      id: 'j1',
      type: 'deploy',
      projectId: 'proj1',
      serverId: 'srv1',
      payload: 'not json',
      status: 'running',
      leaseExpiresAt: null,
      attempts: 1,
      error: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
    };
    await expect(notifyDeployOutcome(db, badJob)).resolves.toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });
});

/**
 * Task П7 review (Medium): sweepExpiredJobs is the SECOND terminal-status
 * write path (pipeline.md invariant 14) — a deploy job whose lease expired
 * belonged to a dead worker and never runs `handleDeployJob` in THIS
 * process, so `notifyDeployOutcome` above never fires for it. This proves
 * the real wiring end-to-end through `initWorker`'s `onExpiredDeploy`
 * callback, not just the injected-listener contract (that part is covered
 * by job-queue.test.ts's own sweep tests).
 */
describe('initWorker — expired deploy notifies (task П7 review)', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    vi.stubGlobal(
      'fetch',
      vi.fn<FetchMock>(async () => new Response('{}', { status: 200 })),
    );
  });

  it('sends a notification for a deploy the boot sweep reclaims from a dead worker', async () => {
    const { deploymentId } = seedDeployJob(db, 'les-mubles');
    configureTelegram(db);
    setPlainSetting(db, NOTIFY_ON_SUCCESS_SETTING_KEY, 'true');

    // Simulate a dead worker: claim the job (status → 'running'), then force
    // its lease into the past — the same setup as job-queue.test.ts's "sweep
    // fails jobs with expired leases" test, but exercised through the real
    // initWorker wiring instead of calling sweepExpiredJobs directly.
    const claimed = claimNextJob(db)!;
    db.run(
      sql`UPDATE jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ${claimed.id}`,
    );
    db.update(deployments)
      .set({ status: 'building' })
      .where(eq(deployments.id, deploymentId))
      .run();

    // startWorker's boot sweep runs SYNCHRONOUSLY inside initWorker, before
    // any timer fires (same guarantee job-queue.test.ts's "startWorker —
    // boot sweep" describe block pins) — so no await/timer advance is needed
    // before the deployment row is already 'failed' and the fetch mock
    // already recorded the call it triggered.
    const runtime = initWorker(db);
    try {
      const dep = db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
      expect(dep?.status).toBe('failed');
      expect(dep?.error).toMatch(/restarted/);

      const fetchMock = vi.mocked(fetch);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toContain('sendMessage');
      const body = JSON.parse((init as RequestInit).body as string);
      expect(body.text).toContain('les-mubles');
    } finally {
      await runtime.controller.stop();
    }
  });

  /**
   * Дефект F-4: сквозная проверка через НАСТОЯЩИЙ `initWorker` — boot-sweep
   * обязан снять с проекта `'deploying'`, иначе шапка проекта в панели
   * навсегда держит «Пересобрать»/«Задеплоить последний» выключенными.
   * Контракт самой калитки (гонки, чужой живой деплой) пришпилен в
   * job-queue.test.ts; здесь важна только живая проводка.
   */
  it('releases the project from deploying on the boot sweep (F-4)', async () => {
    const { deploymentId } = seedDeployJob(db);

    const claimed = claimNextJob(db)!;
    db.run(
      sql`UPDATE jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ${claimed.id}`,
    );
    db.update(deployments)
      .set({ status: 'building' })
      .where(eq(deployments.id, deploymentId))
      .run();
    db.update(projects).set({ status: 'deploying' }).where(eq(projects.id, 'proj1')).run();

    const runtime = initWorker(db);
    try {
      const project = db.select().from(projects).where(eq(projects.id, 'proj1')).get();
      expect(project?.status).toBe('error');
    } finally {
      await runtime.controller.stop();
    }
  });

  it('does not notify twice — the normal deploy handler never runs for a reclaimed job', async () => {
    const { deploymentId } = seedDeployJob(db);
    configureTelegram(db);
    setPlainSetting(db, NOTIFY_ON_SUCCESS_SETTING_KEY, 'true');

    const claimed = claimNextJob(db)!;
    db.run(
      sql`UPDATE jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ${claimed.id}`,
    );
    db.update(deployments)
      .set({ status: 'building' })
      .where(eq(deployments.id, deploymentId))
      .run();

    const runtime = initWorker(db);
    try {
      // Exactly one notification from the sweep — nothing re-claims and
      // re-runs this job through the `deploy` handler (it is no longer
      // 'queued'), so `notifyDeployOutcome` cannot double-fire for it.
      expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.controller.stop();
    }
  });
});
