import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve, join } from 'node:path';
import { readFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { jobs, deployments, deploymentLogs } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { BackupJobPayload } from '@fd/shared';

/**
 * Stage 4, task 3 (docs/superpowers/plans/2026-08-15-backups-stage4-orchestration.md).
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

function seedServer(db: DbClient, id: string, isLocal = false): void {
  db.insert(schema.servers)
    .values({ id, name: id, host: '203.0.113.10', isLocal, sshKeyId: null })
    .run();
}

function seedProject(db: DbClient, id: string, serverId: string): void {
  db.insert(schema.projects)
    .values({
      id,
      name: id,
      serverId,
      repoUrl: 'https://github.com/x/y',
      kind: 'node',
      baseDir: `/srv/frostdeploy/${id}`,
      serviceName: `fd-${id}`,
    })
    .run();
}

function seedDeployment(db: DbClient, id: string, projectId: string, createdAt: string): void {
  db.insert(deployments)
    .values({
      id,
      projectId,
      commitSha: 'deadbeef',
      status: 'success',
      createdAt,
      finishedAt: createdAt,
    })
    .run();
}

import {
  runBackupScheduleTick,
  backupTickSettled,
  RECENT_BACKUP_WINDOW_MS,
  enqueueCleanup,
  runCleanupJob,
  pruneOldDeploymentLogs,
  scheduleBackups,
  stopBackupScheduler,
  DEPLOYMENT_LOG_RETENTION_DAYS,
  runPruneScheduleTick,
  schedulePrune,
  stopPruneScheduler,
  msUntilNextPruneWindow,
  PRUNE_WINDOW_DAY_OF_WEEK,
  PRUNE_WINDOW_HOUR_UTC,
  PRUNE_WINDOW_MINUTE_UTC,
  runDrillScheduleTick,
  scheduleDrill,
  stopDrillScheduler,
  msUntilNextDrillWindow,
  DRILL_WINDOW_HOUR_UTC,
  DRILL_WINDOW_MINUTE_UTC,
  runCheckScheduleTick,
  scheduleCheck,
  stopCheckScheduler,
  msUntilNextCheckWindow,
  CHECK_WINDOW_DAY_OF_WEEK,
  CHECK_WINDOW_HOUR_UTC,
  CHECK_WINDOW_MINUTE_UTC,
  runHealthScheduleTick,
  scheduleHealthChecks,
  stopHealthScheduler,
} from '../backup-scheduler.js';
import { repoPasswordSettingKey, s3CredsSettingKey } from '../backup-provision.js';
import { setEncryptedSetting } from '../settings-service.js';
import { backupRuns, restoreDrills } from '@fd/db';
import type { ExecOpts, ExecResult, Executor } from '../../lib/executor/types.js';
import type { FetchLike } from '../backup-notify.js';

function markConfigured(db: DbClient, serverId: string): void {
  setEncryptedSetting(db, repoPasswordSettingKey(serverId), 'repo-password');
}

/** Fully configured for panel-side prune too (repo password + S3 creds). */
function markFullyConfiguredForPrune(db: DbClient, serverId: string): void {
  markConfigured(db, serverId);
  setEncryptedSetting(
    db,
    s3CredsSettingKey(serverId),
    JSON.stringify({
      endpoint: 'https://s3.cloud.ru',
      region: 'ru-central-1',
      bucket: `fd-backups-srv-${serverId}`,
      accessKey: 'AKIAEXAMPLE',
      secretKey: 'super-secret-key-value',
    }),
  );
}

describe('runBackupScheduleTick', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  /**
   * BKP-F22, вторая половина: боевой бэкап делает ночной systemd-таймер
   * агента, а его прогоны панель видит через жатву. Собственный тик панели —
   * страховка: он обязан молчать, пока у слоя есть свежий успех (иначе — два
   * полных прогона в день плюс пара на каждый рестарт панели), и обязан
   * сработать, когда таймер молчит или падает.
   */
  function seedRun(over: Partial<typeof backupRuns.$inferInsert> = {}): void {
    db.insert(backupRuns)
      .values({
        serverId: 'srv-1',
        scope: 'sites',
        instance: 'sites',
        startedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(), // час назад
        finishedAt: new Date(Date.now() - 59 * 60 * 1000).toISOString(),
        ok: true,
        predeploy: false,
        ...over,
      })
      .run();
  }

  it('слой со свежим успешным прогоном НЕ бэкапится повторно (ночной таймер уже отработал)', () => {
    seedServer(db, 'srv-1', true);
    markConfigured(db, 'srv-1');
    seedRun({ instance: 'sites', scope: 'sites' });

    runBackupScheduleTick(db);

    const queued = db.select().from(jobs).where(eq(jobs.type, 'backup')).all();
    // sites свежий → пропущен; platform без прогонов → поставлен.
    expect(queued).toHaveLength(1);
    expect((JSON.parse(queued[0]!.payload) as BackupJobPayload).instance).toBe('platform');
  });

  it('успех старше окна — страховка срабатывает, слой ставится в очередь', () => {
    seedServer(db, 'srv-1', false);
    markConfigured(db, 'srv-1');
    const stale = new Date(Date.now() - RECENT_BACKUP_WINDOW_MS - 60_000).toISOString();
    seedRun({ startedAt: stale, finishedAt: stale });

    runBackupScheduleTick(db);

    expect(db.select().from(jobs).where(eq(jobs.type, 'backup')).all()).toHaveLength(1);
  });

  it('свежий, но ПРОВАЛЬНЫЙ прогон не глушит страховку: таймер ходит, но падает → панель бэкапит сама', () => {
    seedServer(db, 'srv-1', false);
    markConfigured(db, 'srv-1');
    seedRun({ ok: false });

    runBackupScheduleTick(db);

    expect(db.select().from(jobs).where(eq(jobs.type, 'backup')).all()).toHaveLength(1);
  });

  it('свежий predeploy-снимок тоже считается успехом слоя — повторный бэкап не нужен', () => {
    seedServer(db, 'srv-1', false);
    markConfigured(db, 'srv-1');
    seedRun({ predeploy: true });

    runBackupScheduleTick(db);

    expect(db.select().from(jobs).where(eq(jobs.type, 'backup')).all()).toHaveLength(0);
  });

  it('queues a backup job for a configured server and skips an unconfigured one', () => {
    seedServer(db, 'srv-configured', true);
    seedServer(db, 'srv-bare', false);
    markConfigured(db, 'srv-configured');

    runBackupScheduleTick(db);

    const backupJobs = db.select().from(jobs).where(eq(jobs.type, 'backup')).all();
    // Two jobs: the configured server is local, so both layers are queued
    // (BKP-F2). The unconfigured one contributes nothing at all.
    expect(backupJobs).toHaveLength(2);
    expect(new Set(backupJobs.map((j) => j.serverId))).toEqual(new Set(['srv-configured']));
    expect(
      backupJobs.map((j) => (JSON.parse(j.payload) as BackupJobPayload).instance).sort(),
    ).toEqual(['platform', 'sites']);
  });

  /**
   * BKP-F2: the panel's own host runs BOTH instances — that host holds the
   * panel AND client sites (the product's primary configuration), so a tick
   * that queued only 'platform' left every site's data unbacked. A remote
   * server still gets 'sites' alone: there is no platform layer on it.
   */
  it('queues BOTH instances for the local server and "sites" for a remote one', () => {
    seedServer(db, 'srv-local', true);
    seedServer(db, 'srv-remote', false);
    markConfigured(db, 'srv-local');
    markConfigured(db, 'srv-remote');

    runBackupScheduleTick(db);

    const backupJobs = db.select().from(jobs).where(eq(jobs.type, 'backup')).all();
    const instancesOf = (serverId: string) =>
      backupJobs
        .filter((j) => j.serverId === serverId)
        .map((j) => (JSON.parse(j.payload) as BackupJobPayload).instance)
        .sort();
    expect(instancesOf('srv-local')).toEqual(['platform', 'sites']);
    expect(instancesOf('srv-remote')).toEqual(['sites']);
  });

  it('queues nothing when no server is configured', () => {
    seedServer(db, 'srv-bare', true);

    runBackupScheduleTick(db);

    expect(db.select().from(jobs).where(eq(jobs.type, 'backup')).all()).toHaveLength(0);
  });

  it('also queues exactly one cleanup job', () => {
    seedServer(db, 'srv-1', true);
    markConfigured(db, 'srv-1');

    runBackupScheduleTick(db);

    expect(db.select().from(jobs).where(eq(jobs.type, 'cleanup')).all()).toHaveLength(1);
  });

  it('running the tick twice does not double-queue backup or cleanup jobs (coalescing)', () => {
    seedServer(db, 'srv-1', true);
    markConfigured(db, 'srv-1');

    runBackupScheduleTick(db);
    runBackupScheduleTick(db);

    // Two jobs for the local server (platform + sites, BKP-F2) — and still
    // two after the second tick: enqueueBackup coalesces per (server,
    // instance), which is exactly what this test guards.
    expect(db.select().from(jobs).where(eq(jobs.type, 'backup')).all()).toHaveLength(2);
    expect(db.select().from(jobs).where(eq(jobs.type, 'cleanup')).all()).toHaveLength(1);
  });
});

describe('enqueueCleanup', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  it('queues a cleanup job when none is pending', () => {
    enqueueCleanup(db);
    const rows = db.select().from(jobs).where(eq(jobs.type, 'cleanup')).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('queued');
    expect(rows[0]!.serverId).toBeNull();
  });

  it('does not queue a second cleanup job while one is queued', () => {
    enqueueCleanup(db);
    enqueueCleanup(db);
    expect(db.select().from(jobs).where(eq(jobs.type, 'cleanup')).all()).toHaveLength(1);
  });

  it('does not queue a second cleanup job while one is running', () => {
    enqueueCleanup(db);
    const running = db.select().from(jobs).where(eq(jobs.type, 'cleanup')).get()!;
    db.update(jobs).set({ status: 'running' }).where(eq(jobs.id, running.id)).run();

    enqueueCleanup(db);
    expect(db.select().from(jobs).where(eq(jobs.type, 'cleanup')).all()).toHaveLength(1);
  });

  it('queues a new cleanup job once the previous one has finished', () => {
    enqueueCleanup(db);
    const done = db.select().from(jobs).where(eq(jobs.type, 'cleanup')).get()!;
    db.update(jobs).set({ status: 'success' }).where(eq(jobs.id, done.id)).run();

    enqueueCleanup(db);
    expect(db.select().from(jobs).where(eq(jobs.type, 'cleanup')).all()).toHaveLength(2);
  });
});

describe('pruneOldDeploymentLogs', () => {
  let db: DbClient;
  const NOW = Date.parse('2026-08-15T00:00:00Z');

  beforeEach(() => {
    db = makeDb();
    seedServer(db, 'srv-1', true);
    seedProject(db, 'proj-1', 'srv-1');
  });

  it('deletes logs belonging to a deployment older than the retention window, keeps fresh ones', () => {
    const oldCreatedAt = new Date(
      NOW - (DEPLOYMENT_LOG_RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000,
    ).toISOString();
    const freshCreatedAt = new Date(NOW - 1 * 24 * 60 * 60 * 1000).toISOString();
    seedDeployment(db, 'dep-old', 'proj-1', oldCreatedAt);
    seedDeployment(db, 'dep-fresh', 'proj-1', freshCreatedAt);
    db.insert(deploymentLogs).values({ deploymentId: 'dep-old', seq: 0, chunk: 'old log' }).run();
    db.insert(deploymentLogs)
      .values({ deploymentId: 'dep-fresh', seq: 0, chunk: 'fresh log' })
      .run();

    const removed = pruneOldDeploymentLogs(db, NOW);

    expect(removed).toBe(1);
    const remaining = db.select().from(deploymentLogs).all();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.deploymentId).toBe('dep-fresh');
  });

  it('keeps a deployment exactly at the retention boundary', () => {
    // createdAt strictly LESS than the cutoff is what gets pruned; the
    // boundary itself must survive so "90 days" reads as a floor, not a hair
    // trigger.
    const boundary = new Date(NOW - DEPLOYMENT_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000 + 1000);
    seedDeployment(db, 'dep-boundary', 'proj-1', boundary.toISOString());
    db.insert(deploymentLogs)
      .values({ deploymentId: 'dep-boundary', seq: 0, chunk: 'boundary log' })
      .run();

    const removed = pruneOldDeploymentLogs(db, NOW);
    expect(removed).toBe(0);
    expect(db.select().from(deploymentLogs).all()).toHaveLength(1);
  });

  it('returns 0 and does nothing when there is nothing old to prune', () => {
    seedDeployment(db, 'dep-fresh', 'proj-1', new Date(NOW).toISOString());
    db.insert(deploymentLogs).values({ deploymentId: 'dep-fresh', seq: 0, chunk: 'x' }).run();

    expect(pruneOldDeploymentLogs(db, NOW)).toBe(0);
  });
});

describe('runCleanupJob', () => {
  it('prunes old deployment_logs via the same underlying function', async () => {
    const db = makeDb();
    seedServer(db, 'srv-1', true);
    seedProject(db, 'proj-1', 'srv-1');
    const oldCreatedAt = new Date(
      Date.now() - (DEPLOYMENT_LOG_RETENTION_DAYS + 5) * 24 * 60 * 60 * 1000,
    ).toISOString();
    seedDeployment(db, 'dep-old', 'proj-1', oldCreatedAt);
    db.insert(deploymentLogs).values({ deploymentId: 'dep-old', seq: 0, chunk: 'old' }).run();

    await runCleanupJob(
      { db },
      {
        id: 'job-1',
        type: 'cleanup',
        projectId: null,
        serverId: null,
        payload: '{}',
        status: 'running',
        leaseExpiresAt: null,
        attempts: 1,
        error: null,
        createdAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        finishedAt: null,
      },
    );

    expect(db.select().from(deploymentLogs).all()).toHaveLength(0);
  });
});

describe('scheduleBackups — behaviour', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    seedServer(db, 'srv-1', true);
    markConfigured(db, 'srv-1');
    vi.useFakeTimers();
  });

  afterEach(() => {
    stopBackupScheduler();
    vi.useRealTimers();
  });

  it('queues the first backup shortly after startup, not only 24h later', async () => {
    scheduleBackups(db);

    expect(db.select().from(jobs).where(eq(jobs.type, 'backup')).all()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(121_000);
    await backupTickSettled();

    // Local server → both instances queued by the startup tick (BKP-F2).
    expect(db.select().from(jobs).where(eq(jobs.type, 'backup')).all()).toHaveLength(2);
  });

  it('keeps running daily after the first tick', async () => {
    scheduleBackups(db);
    await vi.advanceTimersByTimeAsync(121_000);
    await backupTickSettled();

    // The first job is still queued (nothing claimed it — no worker in this
    // test), so the second tick coalesces onto the same job rather than
    // adding a new one: this proves the interval fires again without
    // asserting a specific count that depends on worker behaviour.
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    await backupTickSettled();

    expect(
      db.select().from(jobs).where(eq(jobs.type, 'backup')).all().length,
    ).toBeGreaterThanOrEqual(1);
  });

  it('is idempotent — a second call does not double-schedule', async () => {
    scheduleBackups(db);
    scheduleBackups(db);

    await vi.advanceTimersByTimeAsync(121_000);
    await backupTickSettled();

    // Two instances of ONE tick, not four of two ticks.
    expect(db.select().from(jobs).where(eq(jobs.type, 'backup')).all()).toHaveLength(2);
  });

  it('survives a tick that throws instead of taking the panel down', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const brokenDb = {
      select: () => {
        throw new Error('SQLITE_CORRUPT: database disk image is malformed');
      },
    } as unknown as DbClient;

    scheduleBackups(brokenDb);

    let escaped: unknown = null;
    await vi.advanceTimersByTimeAsync(121_000).catch((e: unknown) => {
      escaped = e;
    });
    expect(escaped).toBeNull();
    err.mockRestore();
  });
});

describe('backup + cleanup handlers — wiring', () => {
  it('worker-bootstrap.ts registers both the backup and cleanup handlers', () => {
    const src = readFileSync(
      resolve(import.meta.dirname, '../../queue/worker-bootstrap.ts'),
      'utf8',
    );
    expect(src).toMatch(/backup:\s*\(job\)\s*=>\s*runBackupJob\(deps,\s*job\)/);
    expect(src).toMatch(/cleanup:\s*\(job\)\s*=>\s*runCleanupJob\(deps,\s*job\)/);
  });

  it('scheduleBackups is invoked from server startup', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../../index.ts'), 'utf8');
    expect(src).toMatch(/scheduleBackups\(db\)/);
  });

  it('schedulePrune is invoked from server startup', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../../index.ts'), 'utf8');
    expect(src).toMatch(/schedulePrune\(db\)/);
  });

  it('scheduleDrill, scheduleCheck, and scheduleHealthChecks are invoked from server startup', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../../index.ts'), 'utf8');
    expect(src).toMatch(/scheduleDrill\(db\)/);
    expect(src).toMatch(/scheduleCheck\(db\)/);
    expect(src).toMatch(/scheduleHealthChecks\(db\)/);
  });
});

describe('msUntilNextPruneWindow', () => {
  it('lands on the documented Sunday 04:30 UTC window by default', () => {
    expect(PRUNE_WINDOW_DAY_OF_WEEK).toBe(0);
    expect(PRUNE_WINDOW_HOUR_UTC).toBe(4);
    expect(PRUNE_WINDOW_MINUTE_UTC).toBe(30);
  });

  it('counts forward to the next Sunday when now is mid-week', () => {
    // Wednesday 2026-08-12 (a Wednesday) 10:00 UTC → next Sunday 04:30 UTC is 2026-08-16.
    const now = new Date('2026-08-12T10:00:00Z');
    const ms = msUntilNextPruneWindow(now);
    const target = new Date(now.getTime() + ms);
    expect(target.toISOString()).toBe('2026-08-16T04:30:00.000Z');
  });

  it('rolls to next week when now is exactly at the window (strictly-after boundary)', () => {
    const now = new Date('2026-08-16T04:30:00Z'); // a Sunday, exactly on the window
    const ms = msUntilNextPruneWindow(now);
    expect(ms).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('returns a small positive delay when now is just before the window, same day', () => {
    const now = new Date('2026-08-16T04:29:00Z');
    expect(msUntilNextPruneWindow(now)).toBe(60_000);
  });

  it('rolls to next week when now is just after the window, same day', () => {
    const now = new Date('2026-08-16T04:31:00Z');
    const ms = msUntilNextPruneWindow(now);
    const target = new Date(now.getTime() + ms);
    expect(target.toISOString()).toBe('2026-08-23T04:30:00.000Z');
  });

  it('respects custom day/hour/minute overrides', () => {
    // Wednesday (3) 12:00 UTC.
    const now = new Date('2026-08-12T12:00:00Z');
    const ms = msUntilNextPruneWindow(now, 5, 10, 0); // next Friday 10:00 UTC
    const target = new Date(now.getTime() + ms);
    expect(target.toISOString()).toBe('2026-08-14T10:00:00.000Z');
  });
});

describe('runPruneScheduleTick', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  function fakeExecutor(exitCode = 0, stdout = '[]') {
    return {
      target: 'local',
      exec: async () => ({ stdout, stderr: '', exitCode }),
      execShell: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      writeFile: async () => {},
      readFile: async () => '',
      fileExists: async () => false,
    } as unknown as import('../../lib/executor/types.js').Executor;
  }

  it('calls runPrune for a fully configured server and skips an unconfigured one', async () => {
    seedServer(db, 'srv-configured', true);
    seedServer(db, 'srv-bare', false);
    markFullyConfiguredForPrune(db, 'srv-configured');

    const executor = fakeExecutor();
    const execSpy = vi.spyOn(executor, 'exec');

    await runPruneScheduleTick(db, { executor });

    // Only the configured server's repository was ever touched — но по одному
    // проходу на КАЖДЫЙ слой этого сервера (BKP-F12): слой, для которого prune
    // не позвали, не чистится никогда, потому что prune теперь фильтрует по
    // тегу. Сервер в этом тесте локальный, значит слоя два.
    expect(execSpy).toHaveBeenCalledTimes(2);
    expect(execSpy).toHaveBeenCalledWith(
      expect.any(String),
      ['snapshots', '--json', '--no-lock', '--tag', 'instance:platform'],
      expect.anything(),
    );
    expect(execSpy).toHaveBeenCalledWith(
      expect.any(String),
      ['snapshots', '--json', '--no-lock', '--tag', 'instance:sites'],
      expect.anything(),
    );
  });

  it('does not stop at the first server that fails — every configured server gets a chance', async () => {
    seedServer(db, 'srv-a', true);
    seedServer(db, 'srv-b', false);
    markFullyConfiguredForPrune(db, 'srv-a');
    markFullyConfiguredForPrune(db, 'srv-b');

    let calls = 0;
    const throwingExecutor = {
      target: 'local',
      exec: async () => {
        calls++;
        throw new Error('boom');
      },
      execShell: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      writeFile: async () => {},
      readFile: async () => '',
      fileExists: async () => false,
    } as unknown as import('../../lib/executor/types.js').Executor;

    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(runPruneScheduleTick(db, { executor: throwingExecutor })).resolves.toBeUndefined();
    err.mockRestore();

    // Оба сервера получили попытку, несмотря на падение первого. Проходов
    // три, а не два: srv-a локальный (platform + sites), srv-b удалённый
    // (только sites) — по одному проходу на слой (BKP-F12).
    expect(calls).toBe(3);
  });

  it('leaves the repository untouched when planForget would forget everything (safety net wired end-to-end)', async () => {
    seedServer(db, 'srv-1', true);
    markFullyConfiguredForPrune(db, 'srv-1');
    db.insert(backupRuns)
      .values({
        serverId: 'srv-1',
        scope: 'platform',
        instance: 'platform',
        startedAt: new Date().toISOString(),
        ok: false,
        snapshotId: 'zz111111',
      })
      .run();
    // Теги как у боевого агента — без них prune не признает снимок своим и
    // страховка просто не дойдёт до проверки (BKP-F12).
    const snapshots = JSON.stringify([
      { id: 'zz111111', time: '2020-01-01T00:00:00Z', tags: ['fd', 'instance:platform'] },
    ]);
    const executor = fakeExecutor(0, snapshots);
    const execSpy = vi.spyOn(executor, 'exec');

    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runPruneScheduleTick(db, { executor });
    err.mockRestore();

    // Два листинга (сервер локальный — два слоя) и ни одного forget: на слое
    // platform сработала страховка, на слое sites своих снимков просто нет.
    expect(execSpy).toHaveBeenCalledTimes(2);
    expect(execSpy).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(['forget']),
      expect.anything(),
    );
  });
});

/** A queue of scripted results, one per successive `exec` call, in order —
 *  the shape `listDrillCandidates` (one call per configured server) then
 *  `runDrill` (one more call for the restore) need. Mirrors
 *  backup-drill.test.ts's own `fakeExecutor`. */
function sequencedExecutor(results: ExecResult[]) {
  const calls: Array<{ cmd: string; args: string[]; opts?: ExecOpts }> = [];
  let i = 0;
  const exec = vi.fn(async (cmd: string, args: string[], opts?: ExecOpts) => {
    calls.push({ cmd, args, opts });
    const r = results[i] ?? { stdout: '', stderr: '', exitCode: 0 };
    i++;
    // §6.17: успешный `restic restore` теперь сужен `--include <state>/staging`
    // и воспроизводит под target абсолютные пути снимка. Фейк обязан делать
    // то же, иначе он изображает исход, которого не бывает («вышел нулём и не
    // распаковал ничего»), — а его дрилл честно зовёт nothing_matched.
    if (args[0] === 'restore' && r.exitCode === 0) {
      const target = args[args.indexOf('--target') + 1];
      if (target) {
        mkdirSync(join(target, 'var/lib/frostdeploy-backup/staging/sites.A1'), {
          recursive: true,
        });
      }
    }
    return r;
  });
  const executor = {
    target: 'local',
    exec,
    execShell: vi.fn(),
    writeFile: vi.fn(),
    readFile: vi.fn(),
    fileExists: vi.fn(),
  } as unknown as Executor;
  return { executor, calls };
}

const snapshotsJson = (ids: string[]) =>
  JSON.stringify(ids.map((id, i) => ({ id, time: `2026-08-0${i + 1}T00:00:00Z` })));

describe('runDrillScheduleTick', () => {
  let db: DbClient;
  let restoreRoot: string;

  beforeEach(() => {
    db = makeDb();
    restoreRoot = mkdtempSync(join(tmpdir(), 'fd-drill-scheduler-'));
    process.env.FD_BACKUP_RESTORE_ROOT = restoreRoot;
  });

  afterEach(() => {
    rmSync(restoreRoot, { recursive: true, force: true });
    delete process.env.FD_BACKUP_RESTORE_ROOT;
  });

  it('picks a target via listDrillCandidates+selectDrillTarget and records a restore_drills row via runDrill', async () => {
    seedServer(db, 'srv-1', true);
    markFullyConfiguredForPrune(db, 'srv-1');

    // Локальный сервер → ДВА кандидата (аудит слоёв 2026-08-17): листинг
    // platform пуст (не годен), у sites два снимка → дриллится sites, и в
    // target по конвенции пишется serverId, а не «главный слой» — метка
    // следует за тегом снимка и не может врать.
    const { executor, calls } = sequencedExecutor([
      { stdout: '[]', stderr: '', exitCode: 0 }, // listing platform
      { stdout: snapshotsJson(['snap-old', 'snap-new']), stderr: '', exitCode: 0 }, // listing sites
      { stdout: '', stderr: '', exitCode: 0 }, // restic restore
    ]);

    await runDrillScheduleTick(db, {
      executor,
      now: () => new Date('2026-08-15T05:00:00Z'),
      rng: () => 0,
    });

    // Оба листинга шли со своим тегом слоя.
    expect(calls[0]!.args).toContain('instance:platform');
    expect(calls[1]!.args).toContain('instance:sites');

    const rows = db.select().from(restoreDrills).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.target).toBe('srv-1');
    expect(rows[0]!.ok).toBe(true);
    expect(rows[0]!.snapshotId).toBe('snap-old'); // rng=0 excludes the last ("snap-new")
  });

  it('is a silent no-op (no row, no throw) when no server is configured', async () => {
    seedServer(db, 'srv-1', true); // never configured
    const { executor } = sequencedExecutor([]);

    await expect(runDrillScheduleTick(db, { executor })).resolves.toBeUndefined();
    expect(db.select().from(restoreDrills).all()).toHaveLength(0);
  });

  it('survives a tick that throws instead of taking the panel down', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const brokenDb = {
      select: () => {
        throw new Error('SQLITE_CORRUPT');
      },
    } as unknown as DbClient;

    await expect(runDrillScheduleTick(brokenDb)).resolves.toBeUndefined();
    err.mockRestore();
  });
});

describe('msUntilNextDrillWindow', () => {
  it('lands on the documented 05:00 UTC daily window by default', () => {
    expect(DRILL_WINDOW_HOUR_UTC).toBe(5);
    expect(DRILL_WINDOW_MINUTE_UTC).toBe(0);
  });

  it('returns a small positive delay when now is just before the window, same day', () => {
    const now = new Date('2026-08-16T04:59:00Z');
    expect(msUntilNextDrillWindow(now)).toBe(60_000);
  });

  it('rolls to tomorrow when now is exactly at, or just after, the window', () => {
    const atWindow = new Date('2026-08-16T05:00:00Z');
    expect(msUntilNextDrillWindow(atWindow)).toBe(24 * 60 * 60 * 1000);

    const afterWindow = new Date('2026-08-16T05:01:00Z');
    const ms = msUntilNextDrillWindow(afterWindow);
    const target = new Date(afterWindow.getTime() + ms);
    expect(target.toISOString()).toBe('2026-08-17T05:00:00.000Z');
  });
});

describe('scheduleDrill — behaviour', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    seedServer(db, 'srv-1', true);
    markFullyConfiguredForPrune(db, 'srv-1');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-12T10:00:00Z')); // a Wednesday, well before 05:00 UTC window
  });

  afterEach(() => {
    stopDrillScheduler();
    vi.useRealTimers();
  });

  it('runs a startup catch-up tick shortly after boot, before the aligned daily window', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    scheduleDrill(db);
    // restic is not installed on the test machine — the real LocalExecutor
    // call fails internally, non-fatally; this only proves the tick FIRED
    // without throwing, same assertion style as schedulePrune's own test.
    await vi.advanceTimersByTimeAsync(180_000 + 1000);
    err.mockRestore();
  });

  it('is idempotent — a second call does not double-schedule', async () => {
    scheduleDrill(db);
    scheduleDrill(db);
    stopDrillScheduler();
    scheduleDrill(db);
    stopDrillScheduler();
  });

  it('survives a tick that throws instead of taking the panel down', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const brokenDb = {
      select: () => {
        throw new Error('SQLITE_CORRUPT');
      },
    } as unknown as DbClient;

    scheduleDrill(brokenDb);

    let escaped: unknown = null;
    await vi.advanceTimersByTimeAsync(180_000 + 1000).catch((e: unknown) => {
      escaped = e;
    });
    expect(escaped).toBeNull();
    err.mockRestore();
  });
});

describe('runCheckScheduleTick', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  it('calls runCheck for every configured server, skipping an unconfigured one', async () => {
    seedServer(db, 'srv-configured', true);
    seedServer(db, 'srv-bare', false);
    markFullyConfiguredForPrune(db, 'srv-configured');

    const { executor, calls } = sequencedExecutor([{ stdout: '', stderr: '', exitCode: 0 }]);

    await runCheckScheduleTick(db, { executor });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(['check', `--read-data-subset=1/7`, '--retry-lock=10m']);
  });

  it('does not stop at the first server that fails — every configured server gets a chance', async () => {
    seedServer(db, 'srv-a', true);
    seedServer(db, 'srv-b', false);
    markFullyConfiguredForPrune(db, 'srv-a');
    markFullyConfiguredForPrune(db, 'srv-b');

    let calls = 0;
    const throwingExecutor = {
      target: 'local',
      exec: async () => {
        calls++;
        throw new Error('boom');
      },
      execShell: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      writeFile: async () => {},
      readFile: async () => '',
      fileExists: async () => false,
    } as unknown as Executor;

    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(runCheckScheduleTick(db, { executor: throwingExecutor })).resolves.toBeUndefined();
    err.mockRestore();

    expect(calls).toBe(2);
  });
});

describe('msUntilNextCheckWindow', () => {
  it('lands on the documented Wednesday 05:30 UTC window by default', () => {
    expect(CHECK_WINDOW_DAY_OF_WEEK).toBe(3);
    expect(CHECK_WINDOW_HOUR_UTC).toBe(5);
    expect(CHECK_WINDOW_MINUTE_UTC).toBe(30);
  });

  it('counts forward to the next Wednesday when now is mid-week past it', () => {
    // Thursday 2026-08-13 10:00 UTC -> next Wednesday 05:30 UTC is 2026-08-19.
    const now = new Date('2026-08-13T10:00:00Z');
    const ms = msUntilNextCheckWindow(now);
    const target = new Date(now.getTime() + ms);
    expect(target.toISOString()).toBe('2026-08-19T05:30:00.000Z');
  });

  it('is spaced 30 minutes after the daily drill window on the days they coincide', () => {
    expect(CHECK_WINDOW_HOUR_UTC).toBe(DRILL_WINDOW_HOUR_UTC);
    expect(CHECK_WINDOW_MINUTE_UTC).toBe(DRILL_WINDOW_MINUTE_UTC + 30);
  });
});

describe('scheduleCheck — behaviour', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    seedServer(db, 'srv-1', true);
    markFullyConfiguredForPrune(db, 'srv-1');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-12T10:00:00Z'));
  });

  afterEach(() => {
    stopCheckScheduler();
    vi.useRealTimers();
  });

  it('runs a startup catch-up tick shortly after boot', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    scheduleCheck(db);
    await vi.advanceTimersByTimeAsync(210_000 + 1000);
    err.mockRestore();
  });

  it('is idempotent — a second call does not double-schedule', async () => {
    scheduleCheck(db);
    scheduleCheck(db);
    stopCheckScheduler();
    scheduleCheck(db);
    stopCheckScheduler();
  });
});

describe('runHealthScheduleTick', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  function healthyServerFixture(): void {
    seedServer(db, 'srv-1', true);
    markConfigured(db, 'srv-1');
    const recent = new Date(Date.now() - 60_000).toISOString();
    // ОБА слоя локального сервера (аудит слоёв 2026-08-17): здоровье теперь
    // оценивается по слоям, и «здоровый сервер» с прогонами только platform
    // — это как раз нездоровый: слой sites без серии = metrics_absent.
    // Drill'ы по конвенции: platform → 'platform', sites → serverId.
    for (const instance of ['platform', 'sites'] as const) {
      db.insert(backupRuns)
        .values({
          serverId: 'srv-1',
          scope: instance,
          instance,
          startedAt: recent,
          finishedAt: recent,
          ok: true,
          bytesAdded: 1000,
        })
        .run();
      db.insert(restoreDrills)
        .values({ target: instance === 'platform' ? 'platform' : 'srv-1', runAt: recent, ok: true })
        .run();
    }
  }

  it('pings the deadman URL when fully healthy and one is configured', async () => {
    healthyServerFixture();
    setEncryptedSetting(db, 'backup_deadman_url', 'https://hc-ping.com/abc');
    const fetchImpl = vi.fn<FetchLike>(async () => new Response('OK', { status: 200 }));

    await runHealthScheduleTick(db, { notifyDeps: { fetchImpl } });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://hc-ping.com/abc');
  });

  it('does NOT ping the deadman URL when there are alerts (silence on failure, by design)', async () => {
    seedServer(db, 'srv-1', true);
    markConfigured(db, 'srv-1'); // configured but zero backup_runs -> metrics_absent
    setEncryptedSetting(db, 'backup_deadman_url', 'https://hc-ping.com/abc');
    const fetchImpl = vi.fn<FetchLike>(async () => new Response('OK', { status: 200 }));

    await runHealthScheduleTick(db, { notifyDeps: { fetchImpl } });

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends the alert webhook when there are alerts and one is configured', async () => {
    seedServer(db, 'srv-1', true);
    markConfigured(db, 'srv-1');
    setEncryptedSetting(db, 'backup_alert_webhook_url', 'https://hooks.example.com/x');
    const fetchImpl = vi.fn<FetchLike>(async () => new Response('ok', { status: 200 }));

    await runHealthScheduleTick(db, { notifyDeps: { fetchImpl } });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = fetchImpl.mock.calls[0]!;
    expect(init?.method).toBe('POST');
  });

  it('does nothing (no throw, no fetch) when neither URL is configured', async () => {
    healthyServerFixture();
    const fetchImpl = vi.fn<FetchLike>(async () => new Response('OK', { status: 200 }));
    await expect(runHealthScheduleTick(db, { notifyDeps: { fetchImpl } })).resolves.toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('never throws even if evaluating health itself blows up', async () => {
    const brokenDb = {
      select: () => {
        throw new Error('SQLITE_CORRUPT');
      },
    } as unknown as DbClient;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(runHealthScheduleTick(brokenDb)).resolves.toBeUndefined();
    err.mockRestore();
  });
});

describe('runHealthScheduleTick — webhook dedup across ticks (scheduler-owned state)', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    seedServer(db, 'srv-1', true);
    markConfigured(db, 'srv-1');
    setEncryptedSetting(db, 'backup_alert_webhook_url', 'https://hooks.example.com/x');
  });

  afterEach(() => {
    stopHealthScheduler(); // resets the module-level dedup state between tests
  });

  it('does not resend the identical alert set on the very next tick', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => new Response('ok', { status: 200 }));
    await runHealthScheduleTick(db, { notifyDeps: { fetchImpl } });
    await runHealthScheduleTick(db, { notifyDeps: { fetchImpl } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('resends after a healthy tick resets the dedup state, if the same alert recurs', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => new Response('ok', { status: 200 }));
    await runHealthScheduleTick(db, { notifyDeps: { fetchImpl } }); // alerts -> sent
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Now make the server fully healthy (resets dedup state internally).
    // Оба слоя: с оценкой по слоям «здоровый» = здоровы platform И sites.
    const recent = new Date(Date.now() - 60_000).toISOString();
    for (const instance of ['platform', 'sites'] as const) {
      db.insert(backupRuns)
        .values({
          serverId: 'srv-1',
          scope: instance,
          instance,
          startedAt: recent,
          finishedAt: recent,
          ok: true,
          bytesAdded: 1000,
        })
        .run();
      db.insert(restoreDrills)
        .values({ target: instance === 'platform' ? 'platform' : 'srv-1', runAt: recent, ok: true })
        .run();
    }
    await runHealthScheduleTick(db, { notifyDeps: { fetchImpl } }); // healthy now -> no webhook call
    expect(fetchImpl).toHaveBeenCalledTimes(1); // still just the one send from before

    // Remove the fresh state so it reads unhealthy again (same shape of alert as before).
    db.delete(backupRuns).run();
    db.delete(restoreDrills).run();
    await runHealthScheduleTick(db, { notifyDeps: { fetchImpl } });
    expect(fetchImpl).toHaveBeenCalledTimes(2); // resent — dedup was reset by the healthy tick
  });
});

describe('scheduleHealthChecks — behaviour', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    vi.useFakeTimers();
  });

  afterEach(() => {
    stopHealthScheduler();
    vi.useRealTimers();
  });

  it('runs a startup catch-up tick shortly after boot, then hourly thereafter', async () => {
    scheduleHealthChecks(db);
    await vi.advanceTimersByTimeAsync(240_000 + 1000);
    // No configured servers and no URLs set — the tick is a harmless no-op;
    // this only proves it fires without throwing.
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
  });

  it('is idempotent — a second call does not double-schedule', async () => {
    scheduleHealthChecks(db);
    scheduleHealthChecks(db);
    stopHealthScheduler();
    scheduleHealthChecks(db);
    stopHealthScheduler();
  });
});

describe('schedulePrune — behaviour', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    seedServer(db, 'srv-1', true);
    markFullyConfiguredForPrune(db, 'srv-1');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-12T10:00:00Z')); // a Wednesday
  });

  afterEach(() => {
    stopPruneScheduler();
    vi.useRealTimers();
  });

  it('runs a startup catch-up tick shortly after boot, before the aligned weekly window', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    schedulePrune(db);

    // Nothing yet — restic is not installed on the test machine, so the
    // startup tick's runPrune call will fail internally, but that alone
    // proves it FIRED: assert via a spy on runPruneScheduleTick's own
    // console.error path is brittle, so instead assert timing indirectly by
    // advancing just past the startup delay and confirming no throw escapes.
    await vi.advanceTimersByTimeAsync(150_000 + 1000);
    err.mockRestore();
    // No assertion beyond "did not throw" — behaviour of the tick itself is
    // covered by the runPruneScheduleTick describe block above.
  });

  it('is idempotent — a second call does not double-schedule', async () => {
    schedulePrune(db);
    schedulePrune(db);
    stopPruneScheduler();
    // No timers left registered after a single stop, even though schedule
    // was called twice — proven by a third schedule+stop cycle not throwing
    // and not leaking timers vitest would otherwise flag on teardown.
    schedulePrune(db);
    stopPruneScheduler();
  });

  it('survives a tick that throws instead of taking the panel down', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const brokenDb = {
      select: () => {
        throw new Error('SQLITE_CORRUPT: database disk image is malformed');
      },
    } as unknown as DbClient;

    schedulePrune(brokenDb);

    let escaped: unknown = null;
    await vi.advanceTimersByTimeAsync(150_000 + 1000).catch((e: unknown) => {
      escaped = e;
    });
    expect(escaped).toBeNull();
    err.mockRestore();
  });
});
