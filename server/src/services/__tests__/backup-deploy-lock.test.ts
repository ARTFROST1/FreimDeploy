import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { jobs, backupRuns } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { BackupJobPayload } from '@fd/shared';
import type { Executor, ExecResult } from '../../lib/executor/types.js';
import { claimNextJob, completeJob } from '../../queue/job-queue.js';
import { setEncryptedSetting } from '../settings-service.js';
import { repoPasswordSettingKey } from '../backup-provision.js';

/**
 * Stage 4, task 4 (docs/superpowers/plans/2026-08-15-backups-stage4-orchestration.md).
 *
 * Two things pinned down here:
 *
 * 1. `runPredeploySnapshot` (backup-deploy-lock.ts) — unit level, mocked
 *    executor. The end-to-end "a real backup failure does not block a real
 *    deploy" proof lives in
 *    server/src/pipeline/__tests__/backup-deploy-lock.test.ts instead (it
 *    needs the REAL local executor for handleDeployJob's git/fs work, which
 *    would conflict with this file's `vi.mock` of the executor module).
 *
 * 2. The queue invariant this whole task's lock design leans on: claimNextJob
 *    (job-queue.ts) serializes ANY two jobs sharing a server_id, regardless
 *    of type — confirmed here specifically for the (deploy, backup) pair, not
 *    re-derived from the (deploy, deploy) coverage tasks 2-3 already have.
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

function fakeExecutor(opts: { execError?: Error; readFileResult?: string; readFileError?: Error }) {
  const exec = vi.fn(async (): Promise<ExecResult> => {
    if (opts.execError) throw opts.execError;
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  const readFile = vi.fn(async () => {
    if (opts.readFileError) throw opts.readFileError;
    return opts.readFileResult ?? '';
  });
  const executor = {
    target: 'test',
    exec,
    execShell: vi.fn(),
    writeFile: vi.fn(),
    readFile,
    fileExists: vi.fn(),
  } as unknown as Executor;
  return { executor };
}

let currentExecutor: Executor;
const getExecutorMock = vi.fn(async () => currentExecutor);

vi.mock('../../lib/executor/index.js', async () => {
  const actual = await vi.importActual<object>('../../lib/executor/index.js');
  return {
    ...actual,
    getExecutor: (...args: unknown[]) => getExecutorMock(...(args as [])),
  };
});

const resolvePrivateKey = vi.fn(async () => 'fake-key');

import { runPredeploySnapshot } from '../backup-deploy-lock.js';

describe('runPredeploySnapshot', () => {
  let db: DbClient;
  let logs: string[];
  const onLog = (l: string) => logs.push(l);

  beforeEach(() => {
    db = makeDb();
    logs = [];
    getExecutorMock.mockClear();
  });

  it('is a transparent no-op for a server with no backup configured', async () => {
    seedServer(db, 'srv1');
    seedProject(db, 'p1', 'srv1');

    await runPredeploySnapshot(
      { db, resolvePrivateKey },
      { id: 'srv1', isLocal: false },
      'p1',
      onLog,
    );

    expect(getExecutorMock).not.toHaveBeenCalled();
    expect(db.select().from(jobs).all()).toHaveLength(0);
    expect(db.select().from(backupRuns).all()).toHaveLength(0);
    expect(logs).toHaveLength(0);
  });

  it('takes a snapshot for a configured server: creates a predeploy-tagged job row and a backup_runs row', async () => {
    seedServer(db, 'srv1');
    seedProject(db, 'p1', 'srv1');
    setEncryptedSetting(db, repoPasswordSettingKey('srv1'), 'repo-password');

    const summary = {
      message_type: 'summary',
      snapshot_id: 'abc123',
      data_added: 42,
      files_new: 1,
      files_changed: 0,
    };
    const { executor } = fakeExecutor({
      readFileResult: JSON.stringify({
        exit_code: 0,
        started_at: new Date().toISOString(),
        restic_summary: summary,
      }),
    });
    currentExecutor = executor;

    await runPredeploySnapshot(
      { db, resolvePrivateKey },
      { id: 'srv1', isLocal: false },
      'p1',
      onLog,
    );

    expect(getExecutorMock).toHaveBeenCalledTimes(1);

    const jobRows = db.select().from(jobs).all();
    expect(jobRows).toHaveLength(1);
    expect(jobRows[0]!.type).toBe('backup');
    expect(jobRows[0]!.status).toBe('success');
    const payload = JSON.parse(jobRows[0]!.payload) as BackupJobPayload;
    expect(payload.predeploy).toBe(true);
    expect(payload.instance).toBe('sites');

    const runs = db.select().from(backupRuns).all();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.ok).toBe(true);
    expect(runs[0]!.snapshotId).toBe('abc123');
    // Stage-4 review follow-up (migration 0023): the backup_runs row itself
    // must carry the predeploy flag, not just the job payload — this is the
    // correlation key stage 5's 21-day predeploy retention reads.
    expect(runs[0]!.predeploy).toBe(true);

    expect(logs.some((l) => l.includes('Predeploy snapshot'))).toBe(true);
  });

  /**
   * BKP-F2 follow-up: a predeploy snapshot protects what the deploy can
   * damage — the project's shared/ tree — which is the SITES layer on every
   * server, the panel's own host included. The previous 'platform' choice
   * here snapshotted the panel's database before deploying a site on the
   * same machine: a real snapshot of the wrong data.
   */
  it('uses the sites instance even on a local (panel-hosted) server', async () => {
    seedServer(db, 'local1', true);
    seedProject(db, 'p1', 'local1');
    setEncryptedSetting(db, repoPasswordSettingKey('local1'), 'repo-password');
    const { executor } = fakeExecutor({
      readFileResult: JSON.stringify({ exit_code: 0, started_at: new Date().toISOString() }),
    });
    currentExecutor = executor;

    await runPredeploySnapshot(
      { db, resolvePrivateKey },
      { id: 'local1', isLocal: true },
      'p1',
      onLog,
    );

    const payload = JSON.parse(db.select().from(jobs).all()[0]!.payload) as BackupJobPayload;
    expect(payload.instance).toBe('sites');
  });

  it('records a failed run and resolves without throwing when the SSH call fails (deploy must never be blocked)', async () => {
    seedServer(db, 'srv1');
    seedProject(db, 'p1', 'srv1');
    setEncryptedSetting(db, repoPasswordSettingKey('srv1'), 'repo-password');

    const { executor } = fakeExecutor({ execError: new Error('ssh: connection refused') });
    currentExecutor = executor;

    await expect(
      runPredeploySnapshot({ db, resolvePrivateKey }, { id: 'srv1', isLocal: false }, 'p1', onLog),
    ).resolves.toBeUndefined();

    const jobRows = db.select().from(jobs).all();
    expect(jobRows).toHaveLength(1);
    expect(jobRows[0]!.status).toBe('failed');

    const runs = db.select().from(backupRuns).all();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.ok).toBe(false);
    expect(runs[0]!.error).toContain('ssh: connection refused');
    // Even a failed predeploy run is still tagged — retention (stage 5) must
    // be able to tell a failed predeploy snapshot apart from a failed daily one.
    expect(runs[0]!.predeploy).toBe(true);

    expect(logs.some((l) => l.includes('failed'))).toBe(true);
  });

  it('records a failed run when the agent result file cannot be read (agent never ran / crashed)', async () => {
    seedServer(db, 'srv1');
    seedProject(db, 'p1', 'srv1');
    setEncryptedSetting(db, repoPasswordSettingKey('srv1'), 'repo-password');

    const { executor } = fakeExecutor({ readFileError: new Error('ENOENT: no such file') });
    currentExecutor = executor;

    await runPredeploySnapshot(
      { db, resolvePrivateKey },
      { id: 'srv1', isLocal: false },
      'p1',
      onLog,
    );

    const runs = db.select().from(backupRuns).all();
    expect(runs[0]!.ok).toBe(false);
    expect(db.select().from(jobs).all()[0]!.status).toBe('failed');
  });

  it('skips the inline run without failing when a backup for this server is already queued/running', async () => {
    seedServer(db, 'srv1');
    seedProject(db, 'p1', 'srv1');
    setEncryptedSetting(db, repoPasswordSettingKey('srv1'), 'repo-password');
    db.insert(jobs)
      .values({
        type: 'backup',
        serverId: 'srv1',
        payload: JSON.stringify({ instance: 'sites' }),
        status: 'queued',
      })
      .run();

    const { executor } = fakeExecutor({
      readFileResult: JSON.stringify({ exit_code: 0, started_at: new Date().toISOString() }),
    });
    currentExecutor = executor;

    await runPredeploySnapshot(
      { db, resolvePrivateKey },
      { id: 'srv1', isLocal: false },
      'p1',
      onLog,
    );

    expect(getExecutorMock).not.toHaveBeenCalled();
    expect(db.select().from(jobs).all()).toHaveLength(1);
    expect(db.select().from(jobs).all()[0]!.status).toBe('queued');
    expect(db.select().from(backupRuns).all()).toHaveLength(0);
    expect(logs.some((l) => l.includes('skipped'))).toBe(true);
  });
});

describe('queue invariant: deploy and backup jobs of one server are serialized', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    seedServer(db, 'srv1');
  });

  /**
   * This is the fact task 4 was told to confirm rather than re-derive:
   * claimNextJob's own SQL predicate (job-queue.ts) excludes ANY server_id
   * that already has a job 'running' — it does not filter by `type` at all.
   * So a deploy job and a backup job for the same server are ALREADY mutually
   * exclusive with zero new code. If a future change to claimNextJob adds a
   * type-scoped exclusion (e.g. "only exclude same-type jobs"), this test
   * fails loudly instead of the invariant silently disappearing.
   */
  it('a queued backup job cannot be claimed while a deploy job for the same server is running', () => {
    db.insert(jobs)
      .values({ type: 'deploy', serverId: 'srv1', payload: '{}', status: 'queued' })
      .run();
    db.insert(jobs)
      .values({ type: 'backup', serverId: 'srv1', payload: '{}', status: 'queued' })
      .run();

    const first = claimNextJob(db);
    expect(first?.type).toBe('deploy'); // older created_at (inserted first) wins

    expect(claimNextJob(db)).toBeNull();

    completeJob(db, first!.id);

    const third = claimNextJob(db);
    expect(third?.type).toBe('backup');
  });

  it('the reverse also holds: a queued deploy job cannot be claimed while a backup job for the same server is running', () => {
    db.insert(jobs)
      .values({ type: 'backup', serverId: 'srv1', payload: '{}', status: 'queued' })
      .run();
    db.insert(jobs)
      .values({ type: 'deploy', serverId: 'srv1', payload: '{}', status: 'queued' })
      .run();

    const first = claimNextJob(db);
    expect(first?.type).toBe('backup');

    expect(claimNextJob(db)).toBeNull();
  });

  it('a job on a DIFFERENT server is unaffected — serialization is per-server, not global', () => {
    seedServer(db, 'srv2');
    db.insert(jobs)
      .values({ type: 'deploy', serverId: 'srv1', payload: '{}', status: 'queued' })
      .run();
    db.insert(jobs)
      .values({ type: 'backup', serverId: 'srv2', payload: '{}', status: 'queued' })
      .run();

    const first = claimNextJob(db);
    expect(first?.type).toBe('deploy');
    const second = claimNextJob(db);
    expect(second?.type).toBe('backup');
    expect(second?.serverId).toBe('srv2');
  });
});
