import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { jobs, backupRuns } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Job, BackupJobPayload } from '@fd/shared';
import type { Executor, ExecResult } from '../../lib/executor/types.js';

/**
 * Stage 4, task 2 (docs/superpowers/plans/2026-08-15-backups-stage4-orchestration.md).
 *
 * The agent (scripts/fd-backup) is never actually run here — these tests
 * exercise the panel-side contract against last-<instance>.json shapes taken
 * straight from the agent's own "─── Result ───" section, and against
 * restic's own documented --json summary line.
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

function fakeExecutor(opts: {
  execResults?: ExecResult[];
  execError?: Error;
  readFileResult?: string;
  readFileError?: Error;
}) {
  const execCalls: Array<{ cmd: string; args: string[] }> = [];
  const exec = vi.fn(async (cmd: string, args: string[]) => {
    execCalls.push({ cmd, args });
    if (opts.execError) throw opts.execError;
    return opts.execResults?.[0] ?? { stdout: '', stderr: '', exitCode: 0 };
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
  return { executor, execCalls, readFile };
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

import {
  parseResticSummary,
  isResticRunOk,
  recordBackupRun,
  runBackupJob,
  enqueueBackup,
  reportBelongsToRun,
} from '../backup-orchestrator.js';

describe('isResticRunOk', () => {
  it('treats exit 0 as ok', () => {
    expect(isResticRunOk(0)).toBe(true);
  });

  it('treats exit 3 (some files unreadable, snapshot still created) as ok', () => {
    expect(isResticRunOk(3)).toBe(true);
  });

  it('treats any other exit code as a failure', () => {
    expect(isResticRunOk(1)).toBe(false);
    expect(isResticRunOk(2)).toBe(false);
    expect(isResticRunOk(130)).toBe(false);
  });
});

describe('parseResticSummary', () => {
  const validSummary = {
    message_type: 'summary',
    files_new: 5,
    files_changed: 2,
    files_unmodified: 100,
    data_added: 1024,
    data_added_packed: 512,
    total_files_processed: 107,
    snapshot_id: 'abc123def',
  };

  it('extracts snapshotId/bytesAdded/filesNew/filesChanged from a parsed summary object', () => {
    const result = parseResticSummary(validSummary);
    expect(result).toEqual({
      snapshotId: 'abc123def',
      bytesAdded: 1024,
      filesNew: 5,
      filesChanged: 2,
    });
  });

  it('falls back to data_added_packed when data_added is absent', () => {
    const { data_added: _drop, ...rest } = validSummary;
    const result = parseResticSummary(rest);
    expect(result?.bytesAdded).toBe(512);
  });

  it('returns null for a literal JSON null (agent found no summary line at all)', () => {
    expect(parseResticSummary(null)).toBeNull();
  });

  it('returns null for undefined', () => {
    expect(parseResticSummary(undefined)).toBeNull();
  });

  it('returns null for an object missing message_type:"summary"', () => {
    expect(parseResticSummary({ message_type: 'status', percent_done: 0.5 })).toBeNull();
  });

  it('returns null for a summary-shaped object with no snapshot_id', () => {
    expect(parseResticSummary({ message_type: 'summary', files_new: 1 })).toBeNull();
  });

  it('returns null for garbage (a plain string, a number, an array)', () => {
    expect(parseResticSummary('not json')).toBeNull();
    expect(parseResticSummary(42)).toBeNull();
    expect(parseResticSummary([1, 2, 3])).toBeNull();
  });

  it('scans a raw ndjson blob and picks the last valid summary line', () => {
    const blob = [
      JSON.stringify({ message_type: 'status', percent_done: 0.1 }),
      JSON.stringify({ message_type: 'status', percent_done: 0.9 }),
      JSON.stringify(validSummary),
    ].join('\n');
    expect(parseResticSummary(blob)).toEqual({
      snapshotId: 'abc123def',
      bytesAdded: 1024,
      filesNew: 5,
      filesChanged: 2,
    });
  });

  it('skips a truncated trailing line and falls back to nothing when no complete summary exists', () => {
    const blob = [
      JSON.stringify({ message_type: 'status', percent_done: 0.1 }),
      '{"message_type":"summary","files_new":5,"snapshot_i', // cut off mid-write
    ].join('\n');
    expect(parseResticSummary(blob)).toBeNull();
  });

  it('recovers a complete earlier summary line even if the stream ends in garbage', () => {
    const blob = [JSON.stringify(validSummary), '{"message_typ'].join('\n');
    expect(parseResticSummary(blob)?.snapshotId).toBe('abc123def');
  });
});

describe('reportBelongsToRun — граница свежести отчёта (BKP-F10)', () => {
  const runStart = '2026-08-16T21:50:00Z';

  it('принимает отчёт, написанный после старта прогона', () => {
    expect(reportBelongsToRun('2026-08-16T21:50:03Z', runStart)).toBe(true);
  });

  it('принимает отчёт с сервера, чьи часы отстают в пределах запаса', () => {
    expect(reportBelongsToRun('2026-08-16T21:49:00Z', runStart)).toBe(true);
  });

  it('отвергает отчёт предыдущего прогона', () => {
    expect(reportBelongsToRun('2026-08-16T17:17:07Z', runStart)).toBe(false);
  });

  it('отвергает отчёт за пределами запаса на часы', () => {
    expect(reportBelongsToRun('2026-08-16T21:47:00Z', runStart)).toBe(false);
  });

  it.each([
    ['отсутствует', undefined],
    ['не строка', 12345],
    ['мусор вместо даты', 'позавчера'],
  ])('отвергает отчёт, у которого started_at %s', (_label, value) => {
    expect(reportBelongsToRun(value, runStart)).toBe(false);
  });
});

describe('recordBackupRun', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  it('writes a platform-scope row with no project', () => {
    seedServer(db, 'srv-1', true);
    recordBackupRun(db, {
      serverId: 'srv-1',
      scope: 'platform',
      instance: 'platform',
      startedAt: '2026-08-15T00:00:00Z',
      finishedAt: '2026-08-15T00:01:00Z',
      ok: true,
      exitCode: 0,
      snapshotId: 'abc123',
      bytesAdded: 2048,
      filesNew: 3,
      filesChanged: 1,
    });

    const row = db.select().from(backupRuns).where(eq(backupRuns.serverId, 'srv-1')).get()!;
    expect(row.scope).toBe('platform');
    expect(row.projectId).toBeNull();
    expect(row.ok).toBe(true);
    expect(row.snapshotId).toBe('abc123');
    expect(row.bytesAdded).toBe(2048);
  });

  it('writes a failed run with an error and no snapshot id', () => {
    seedServer(db, 'srv-2', false);
    recordBackupRun(db, {
      serverId: 'srv-2',
      scope: 'sites',
      instance: 'sites',
      startedAt: '2026-08-15T00:00:00Z',
      finishedAt: null,
      ok: false,
      exitCode: null,
      error: 'ssh: connection refused',
    });

    const row = db.select().from(backupRuns).where(eq(backupRuns.serverId, 'srv-2')).get()!;
    expect(row.ok).toBe(false);
    expect(row.snapshotId).toBeNull();
    expect(row.error).toBe('ssh: connection refused');
    expect(row.finishedAt).toBeNull();
  });

  it('defaults predeploy to false when omitted', () => {
    seedServer(db, 'srv-3', true);
    recordBackupRun(db, {
      serverId: 'srv-3',
      scope: 'platform',
      instance: 'platform',
      startedAt: '2026-08-15T00:00:00Z',
      finishedAt: '2026-08-15T00:01:00Z',
      ok: true,
      exitCode: 0,
    });

    const row = db.select().from(backupRuns).where(eq(backupRuns.serverId, 'srv-3')).get()!;
    expect(row.predeploy).toBe(false);
  });

  it('writes predeploy=true when explicitly requested', () => {
    seedServer(db, 'srv-4', true);
    recordBackupRun(db, {
      serverId: 'srv-4',
      scope: 'platform',
      instance: 'platform',
      startedAt: '2026-08-15T00:00:00Z',
      finishedAt: '2026-08-15T00:01:00Z',
      ok: true,
      exitCode: 0,
      predeploy: true,
    });

    const row = db.select().from(backupRuns).where(eq(backupRuns.serverId, 'srv-4')).get()!;
    expect(row.predeploy).toBe(true);
  });
});

/**
 * Отчёт агента, принадлежащий ТЕКУЩЕМУ прогону (BKP-F10).
 *
 * Раньше здесь стояла фиксированная дата из прошлого — то есть каждый тест
 * этого файла моделировал невозможное: отчёт, написанный задолго до запуска, и
 * панель его принимала. Ровно так на живом хосте зелёная строка встала поверх
 * упавшего бэкапа. Фикстура обязана быть свежей; несвежесть проверяется
 * отдельными тестами ниже.
 */
function freshReportStart(): string {
  return new Date().toISOString();
}

describe('runBackupJob', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    getExecutorMock.mockClear();
  });

  function makeJob(overrides: Partial<Job> = {}, payload: BackupJobPayload): Job {
    return {
      id: 'job-1',
      type: 'backup',
      projectId: null,
      serverId: 'srv-1',
      payload: JSON.stringify(payload),
      status: 'running',
      leaseExpiresAt: null,
      attempts: 1,
      error: null,
      createdAt: '2026-08-15T00:00:00Z',
      startedAt: '2026-08-15T00:00:00Z',
      finishedAt: null,
      ...overrides,
    };
  }

  it('records a successful run with a full summary (files added, snapshot created)', async () => {
    seedServer(db, 'srv-1', true);
    const resultJson = JSON.stringify({
      instance: 'platform',
      ok: true,
      exit_code: 0,
      started_at: freshReportStart(),
      finished_at: '2026-08-15T03:05:00Z',
      db: [],
      db_failed: [],
      warnings: [],
      restic_summary: {
        message_type: 'summary',
        files_new: 12,
        files_changed: 3,
        data_added: 4096,
        snapshot_id: 'snap-full',
      },
    });
    const { executor, execCalls } = fakeExecutor({ readFileResult: resultJson });
    currentExecutor = executor;

    await runBackupJob({ db, resolvePrivateKey }, makeJob({}, { instance: 'platform' }));

    expect(execCalls).toEqual([
      {
        cmd: 'sudo',
        args: ['/usr/local/lib/frostdeploy/fd-systemctl', 'start', 'fd-backup@platform'],
      },
    ]);
    const row = db.select().from(backupRuns).where(eq(backupRuns.serverId, 'srv-1')).get()!;
    expect(row.ok).toBe(true);
    expect(row.exitCode).toBe(0);
    expect(row.snapshotId).toBe('snap-full');
    expect(row.bytesAdded).toBe(4096);
    expect(row.filesNew).toBe(12);
    expect(row.filesChanged).toBe(3);
    expect(row.error).toBeNull();
  });

  it('records a successful run with no files changed (nothing new to back up)', async () => {
    seedServer(db, 'srv-1', false);
    const resultJson = JSON.stringify({
      instance: 'sites',
      ok: true,
      exit_code: 0,
      started_at: freshReportStart(),
      finished_at: '2026-08-15T03:00:05Z',
      db: [],
      db_failed: [],
      warnings: [],
      restic_summary: {
        message_type: 'summary',
        files_new: 0,
        files_changed: 0,
        data_added: 0,
        snapshot_id: 'snap-empty',
      },
    });
    const { executor } = fakeExecutor({ readFileResult: resultJson });
    currentExecutor = executor;

    await runBackupJob({ db, resolvePrivateKey }, makeJob({}, { instance: 'sites' }));

    const row = db.select().from(backupRuns).where(eq(backupRuns.serverId, 'srv-1')).get()!;
    expect(row.ok).toBe(true);
    expect(row.snapshotId).toBe('snap-empty');
    expect(row.filesNew).toBe(0);
  });

  it('treats restic exit 3 as a valid snapshot, not a failure — even though the agent wrapper itself says ok:false', async () => {
    // scripts/fd-backup sets its own top-level "ok" to (exit_code == 0) only,
    // so exit 3 (some files unreadable, snapshot still created) comes back
    // as {"ok":false,"exit_code":3,...} from the agent. The orchestrator must
    // NOT trust that wrapper "ok" field — it re-derives ok from exit_code via
    // isResticRunOk, which is the whole point of this test.
    seedServer(db, 'srv-1', false);
    const resultJson = JSON.stringify({
      instance: 'sites',
      ok: false,
      exit_code: 3,
      started_at: freshReportStart(),
      finished_at: '2026-08-15T03:02:00Z',
      db: [],
      db_failed: [{ path: 'db/x.db', error: 'permission denied' }],
      warnings: ['some files could not be read'],
      restic_summary: {
        message_type: 'summary',
        files_new: 4,
        files_changed: 0,
        data_added: 256,
        snapshot_id: 'snap-partial',
      },
    });
    const { executor } = fakeExecutor({ readFileResult: resultJson });
    currentExecutor = executor;

    await runBackupJob({ db, resolvePrivateKey }, makeJob({}, { instance: 'sites' }));

    const row = db.select().from(backupRuns).where(eq(backupRuns.serverId, 'srv-1')).get()!;
    expect(row.ok).toBe(true);
    expect(row.exitCode).toBe(3);
    expect(row.snapshotId).toBe('snap-partial');
  });

  it('records ok=false on a genuine restic failure (exit 1) reached through the whole runBackupJob path — SSH ok, result file readable and valid JSON, exit_code neither 0 nor 3', async () => {
    // Distinct from the pure-unit isResticRunOk(1)===false check and from the
    // "infra failed" tests below (SSH error / unreadable file / bad JSON):
    // this is the happy-infra, unhappy-restic path — everything the panel
    // touched worked, restic itself just failed (repository unreachable, out
    // of memory, killed, ...). scripts/fd-backup does not emit a summary line
    // in this case (SUMMARY stays the literal "null" — see its "─── Result
    // ───" section), which is the realistic shape asserted here.
    seedServer(db, 'srv-1', false);
    const resultJson = JSON.stringify({
      instance: 'sites',
      ok: false,
      exit_code: 1,
      started_at: freshReportStart(),
      finished_at: '2026-08-15T03:00:02Z',
      db: [],
      db_failed: [],
      warnings: [],
      restic_summary: null,
    });
    const { executor, execCalls } = fakeExecutor({ readFileResult: resultJson });
    currentExecutor = executor;

    await expect(
      runBackupJob({ db, resolvePrivateKey }, makeJob({}, { instance: 'sites' })),
    ).rejects.toThrow(/exited 1/);

    expect(execCalls).toEqual([
      {
        cmd: 'sudo',
        args: ['/usr/local/lib/frostdeploy/fd-systemctl', 'start', 'fd-backup@sites'],
      },
    ]);
    const row = db.select().from(backupRuns).where(eq(backupRuns.serverId, 'srv-1')).get()!;
    expect(row.ok).toBe(false);
    expect(row.exitCode).toBe(1);
    expect(row.error).toMatch(/exited 1/);
    expect(row.snapshotId).toBeNull();
  });

  it('records ok=false with an error and does not crash on an SSH failure', async () => {
    seedServer(db, 'srv-1', false);
    const { executor } = fakeExecutor({ execError: new Error('ssh: connection refused') });
    currentExecutor = executor;

    await expect(
      runBackupJob({ db, resolvePrivateKey }, makeJob({}, { instance: 'sites' })),
    ).rejects.toThrow(/connection refused/);

    const row = db.select().from(backupRuns).where(eq(backupRuns.serverId, 'srv-1')).get()!;
    expect(row.ok).toBe(false);
    expect(row.error).toMatch(/connection refused/);
    expect(row.snapshotId).toBeNull();
  });

  it('records ok=false when the result file cannot be read after the unit runs', async () => {
    seedServer(db, 'srv-1', false);
    const { executor } = fakeExecutor({
      execResults: [{ stdout: '', stderr: '', exitCode: 1 }],
      readFileError: new Error('cat: /var/lib/frostdeploy-backup/last-sites.json: No such file'),
    });
    currentExecutor = executor;

    await expect(
      runBackupJob({ db, resolvePrivateKey }, makeJob({}, { instance: 'sites' })),
    ).rejects.toThrow(/No such file/);

    const row = db.select().from(backupRuns).where(eq(backupRuns.serverId, 'srv-1')).get()!;
    expect(row.ok).toBe(false);
    expect(row.error).toMatch(/No such file/);
  });

  /**
   * BKP-F10, живой прогон 2026-08-16 — провал, который выглядел успехом.
   *
   * Агент упал (снимок панели не снялся) ДО записи результата. На диске остался
   * отчёт предыдущего прогона — `ok:true`, четырёхчасовой давности. Панель
   * прочитала его и записала успешный бэкап. Ненулевой код `systemctl` при этом
   * игнорируется намеренно: авторитетен отчёт. Но авторитетен он только пока
   * свежий, и вот это надо проверять, а не подразумевать.
   */
  it('не принимает отчёт от ПРЕДЫДУЩЕГО прогона за результат этого', async () => {
    seedServer(db, 'srv-1', true);
    const stale = JSON.stringify({
      instance: 'platform',
      ok: true,
      exit_code: 0,
      started_at: new Date(Date.now() - 4 * 60 * 60_000).toISOString(),
      finished_at: new Date(Date.now() - 4 * 60 * 60_000).toISOString(),
      db: [],
      db_failed: [],
      warnings: [],
      restic_summary: { message_type: 'summary', snapshot_id: 'snap-вчерашний', data_added: 1 },
    });
    const { executor } = fakeExecutor({
      // systemctl вернул провал — ровно как на живом хосте.
      execResults: [{ stdout: '', stderr: '', exitCode: 1 }],
      readFileResult: stale,
    });
    currentExecutor = executor;

    await expect(
      runBackupJob({ db, resolvePrivateKey }, makeJob({}, { instance: 'platform' })),
    ).rejects.toThrow();

    const row = db.select().from(backupRuns).where(eq(backupRuns.serverId, 'srv-1')).get()!;
    expect(row.ok).toBe(false);
    expect(row.error).toMatch(/не оставил отчёт об этом прогоне/);
    // Снимок из чужого прогона не должен попасть в строку: иначе владелец
    // увидит id снимка и решит, что бэкап есть.
    expect(row.snapshotId).toBeNull();
  });

  it('records ok=false when the result file is not valid JSON', async () => {
    seedServer(db, 'srv-1', false);
    const { executor } = fakeExecutor({ readFileResult: '{not json' });
    currentExecutor = executor;

    await expect(
      runBackupJob({ db, resolvePrivateKey }, makeJob({}, { instance: 'sites' })),
    ).rejects.toThrow();

    const row = db.select().from(backupRuns).where(eq(backupRuns.serverId, 'srv-1')).get()!;
    expect(row.ok).toBe(false);
    expect(row.error).toBeTruthy();
  });

  it("carries the job's projectId through onto the backup_runs row when present", async () => {
    seedServer(db, 'srv-1', false);
    seedProject(db, 'proj-1', 'srv-1');
    const resultJson = JSON.stringify({
      instance: 'sites',
      ok: true,
      exit_code: 0,
      started_at: freshReportStart(),
      finished_at: '2026-08-15T03:00:05Z',
      db: [],
      db_failed: [],
      warnings: [],
      restic_summary: null,
    });
    const { executor } = fakeExecutor({ readFileResult: resultJson });
    currentExecutor = executor;

    await runBackupJob(
      { db, resolvePrivateKey },
      makeJob({ projectId: 'proj-1' }, { instance: 'sites', predeploy: true }),
    );

    const row = db.select().from(backupRuns).where(eq(backupRuns.serverId, 'srv-1')).get()!;
    expect(row.projectId).toBe('proj-1');
    expect(row.snapshotId).toBeNull(); // restic_summary was null — no snapshot recorded
    // Stage-4 review follow-up (migration 0023): job payload's predeploy flag
    // must reach the backup_runs row itself, not just live in jobs.payload.
    expect(row.predeploy).toBe(true);
  });

  it('a daily-scheduler run (no predeploy flag in the payload) is recorded with predeploy=false', async () => {
    seedServer(db, 'srv-1', true);
    const resultJson = JSON.stringify({
      instance: 'platform',
      ok: true,
      exit_code: 0,
      started_at: freshReportStart(),
      finished_at: '2026-08-15T03:00:05Z',
      db: [],
      db_failed: [],
      warnings: [],
      restic_summary: null,
    });
    const { executor } = fakeExecutor({ readFileResult: resultJson });
    currentExecutor = executor;

    await runBackupJob({ db, resolvePrivateKey }, makeJob({}, { instance: 'platform' }));

    const row = db.select().from(backupRuns).where(eq(backupRuns.serverId, 'srv-1')).get()!;
    expect(row.predeploy).toBe(false);
  });
});

describe('enqueueBackup', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  function backupJobsFor(serverId: string) {
    return db.select().from(jobs).where(eq(jobs.serverId, serverId)).all();
  }

  it('queues a new backup job for a server with none pending', () => {
    seedServer(db, 'srv-1', true);
    const result = enqueueBackup(db, { serverId: 'srv-1', instance: 'platform' });

    expect(result.coalesced).toBe(false);
    const rows = backupJobsFor('srv-1');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.type).toBe('backup');
    expect(rows[0]!.status).toBe('queued');
    expect(JSON.parse(rows[0]!.payload)).toEqual({ instance: 'platform' });
  });

  it('coalesces a second enqueue for the same server+instance while one is still queued', () => {
    seedServer(db, 'srv-1', true);
    const first = enqueueBackup(db, { serverId: 'srv-1', instance: 'platform' });
    const second = enqueueBackup(db, { serverId: 'srv-1', instance: 'platform' });

    expect(second.coalesced).toBe(true);
    expect(second.jobId).toBe(first.jobId);
    expect(backupJobsFor('srv-1')).toHaveLength(1);
  });

  it('coalesces while a backup job for the same server+instance is RUNNING (not just queued)', () => {
    seedServer(db, 'srv-1', false);
    const first = enqueueBackup(db, { serverId: 'srv-1', instance: 'sites' });
    db.update(jobs).set({ status: 'running' }).where(eq(jobs.id, first.jobId)).run();

    const second = enqueueBackup(db, { serverId: 'srv-1', instance: 'sites' });

    expect(second.coalesced).toBe(true);
    expect(second.jobId).toBe(first.jobId);
    expect(backupJobsFor('srv-1')).toHaveLength(1);
  });

  it('does not coalesce once the earlier job has finished (success/failed/cancelled)', () => {
    seedServer(db, 'srv-1', false);
    const first = enqueueBackup(db, { serverId: 'srv-1', instance: 'sites' });
    db.update(jobs).set({ status: 'success' }).where(eq(jobs.id, first.jobId)).run();

    const second = enqueueBackup(db, { serverId: 'srv-1', instance: 'sites' });

    expect(second.coalesced).toBe(false);
    expect(second.jobId).not.toBe(first.jobId);
    expect(backupJobsFor('srv-1')).toHaveLength(2);
  });

  it('does not coalesce two different servers', () => {
    seedServer(db, 'srv-1', true);
    seedServer(db, 'srv-2', false);
    const first = enqueueBackup(db, { serverId: 'srv-1', instance: 'platform' });
    const second = enqueueBackup(db, { serverId: 'srv-2', instance: 'sites' });

    expect(second.coalesced).toBe(false);
    expect(second.jobId).not.toBe(first.jobId);
  });

  it('carries projectId and predeploy through into the job payload/row', () => {
    seedServer(db, 'srv-1', false);
    seedProject(db, 'proj-1', 'srv-1');
    enqueueBackup(db, {
      serverId: 'srv-1',
      instance: 'sites',
      projectId: 'proj-1',
      predeploy: true,
    });

    const rows = backupJobsFor('srv-1');
    expect(rows[0]!.projectId).toBe('proj-1');
    expect(JSON.parse(rows[0]!.payload)).toEqual({ instance: 'sites', predeploy: true });
  });
});

// ── harvestAgentReports (BKP-F22) ───────────────────────────────────────────
//
// Ночной systemd-таймер запускает агента БЕЗ панели; строку backup_runs писал
// только панельный путь, и ночные прогоны были невидимы (история молчала,
// health не заметил бы провал ночного бэкапа). Жатва читает last-<instance>.json
// и вписывает то, чего в истории ещё нет. Главный подвох — дедупликация при
// РАЗНЫХ часах: панельная строка получает startedAt до старта агента, поэтому
// «отчёт новее startedAt строки» дублировал бы каждый только что записанный
// прогон; сравнивать можно только с КОНЦОМ строки.

import { harvestAgentReports } from '../backup-orchestrator.js';
import { repoPasswordSettingKey } from '../backup-provision.js';
import { setEncryptedSetting } from '../settings-service.js';

function markConfigured(db: DbClient, serverId: string): void {
  setEncryptedSetting(db, repoPasswordSettingKey(serverId), 'repo-password');
}

/** Отчёт агента ровно той формы, что пишет scripts/fd-backup (write_result). */
function agentReport(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    instance: 'sites',
    ok: true,
    exit_code: 0,
    started_at: '2026-08-18T02:50:36Z',
    finished_at: '2026-08-18T02:50:39Z',
    db: [],
    db_failed: [],
    warnings: [],
    restic_summary: {
      message_type: 'summary',
      files_new: 51,
      files_changed: 0,
      data_added: 5433,
      snapshot_id: 'night465172d9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    ...over,
  });
}

describe('harvestAgentReports', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function runsFor(db: DbClient, serverId: string) {
    return db.select().from(backupRuns).where(eq(backupRuns.serverId, serverId)).all();
  }

  it('вписывает ночной прогон таймера с таймстампами и снимком АГЕНТА', async () => {
    const db = makeDb();
    seedServer(db, 'srv-1', false);
    markConfigured(db, 'srv-1');
    const { executor } = fakeExecutor({ readFileResult: agentReport() });
    currentExecutor = executor;

    const recorded = await harvestAgentReports({ db, resolvePrivateKey });

    expect(recorded).toEqual([
      { serverId: 'srv-1', instance: 'sites', startedAt: '2026-08-18T02:50:36Z', ok: true },
    ]);
    const rows = runsFor(db, 'srv-1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      instance: 'sites',
      startedAt: '2026-08-18T02:50:36Z',
      finishedAt: '2026-08-18T02:50:39Z',
      ok: true,
      exitCode: 0,
      snapshotId: 'night465172d9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      filesNew: 51,
      bytesAdded: 5433,
      predeploy: false,
    });
  });

  it('снимок уже записан панельным путём → дубля нет', async () => {
    const db = makeDb();
    seedServer(db, 'srv-1', false);
    markConfigured(db, 'srv-1');
    // Панельная строка того же прогона — со СВОИМИ (панельными) часами.
    recordBackupRun(db, {
      serverId: 'srv-1',
      scope: 'sites',
      instance: 'sites',
      startedAt: '2026-08-18T02:50:30.123Z',
      finishedAt: '2026-08-18T02:50:41.456Z',
      ok: true,
      exitCode: 0,
      snapshotId: 'night465172d9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    const { executor } = fakeExecutor({ readFileResult: agentReport() });
    currentExecutor = executor;

    const recorded = await harvestAgentReports({ db, resolvePrivateKey });

    expect(recorded).toEqual([]);
    expect(runsFor(db, 'srv-1')).toHaveLength(1);
  });

  it('часы разные: отчёт стартовал ПОЗЖЕ startedAt строки, но до её конца → дубля нет', async () => {
    const db = makeDb();
    seedServer(db, 'srv-1', false);
    markConfigured(db, 'srv-1');
    // Прогон без снимка в строке (отчёт-скип и т.п.) — правило снимков не
    // спасёт, работает только граница по времени.
    recordBackupRun(db, {
      serverId: 'srv-1',
      scope: 'sites',
      instance: 'sites',
      startedAt: '2026-08-18T02:50:30.000Z', // панель: до старта агента
      finishedAt: '2026-08-18T02:50:45.000Z', // панель: после конца агента
      ok: true,
      exitCode: 0,
      snapshotId: null,
    });
    const { executor } = fakeExecutor({
      readFileResult: agentReport({ restic_summary: null }), // 02:50:36 — внутри окна строки
    });
    currentExecutor = executor;

    expect(await harvestAgentReports({ db, resolvePrivateKey })).toEqual([]);
    expect(runsFor(db, 'srv-1')).toHaveLength(1);
  });

  it('провал агента (без снимка) новее последней строки → вписан ok=false с причиной', async () => {
    const db = makeDb();
    seedServer(db, 'srv-1', false);
    markConfigured(db, 'srv-1');
    recordBackupRun(db, {
      serverId: 'srv-1',
      scope: 'sites',
      instance: 'sites',
      startedAt: '2026-08-17T02:50:30Z',
      finishedAt: '2026-08-17T02:50:40Z',
      ok: true,
      exitCode: 0,
      snapshotId: 'olderaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    const { executor } = fakeExecutor({
      readFileResult: agentReport({
        ok: false,
        exit_code: 1,
        error: 'restic: Fatal: unable to open repository',
        restic_summary: null,
      }),
    });
    currentExecutor = executor;

    const recorded = await harvestAgentReports({ db, resolvePrivateKey });

    expect(recorded).toHaveLength(1);
    const rows = runsFor(db, 'srv-1');
    expect(rows).toHaveLength(2);
    const harvested = rows.find((r) => r.startedAt === '2026-08-18T02:50:36Z')!;
    expect(harvested.ok).toBe(false);
    expect(harvested.error).toContain('unable to open repository');
    expect(harvested.snapshotId).toBeNull();
  });

  it('сервер с активной backup-джобой пропускается целиком (окно «агент кончил, строки ещё нет»)', async () => {
    const db = makeDb();
    seedServer(db, 'srv-1', false);
    markConfigured(db, 'srv-1');
    enqueueBackup(db, { serverId: 'srv-1', instance: 'sites' });
    const { executor, readFile } = fakeExecutor({ readFileResult: agentReport() });
    currentExecutor = executor;

    expect(await harvestAgentReports({ db, resolvePrivateKey })).toEqual([]);
    expect(readFile).not.toHaveBeenCalled();
    expect(runsFor(db, 'srv-1')).toHaveLength(0);
  });

  it('нечитаемый или битый отчёт — нет строки и нет исключения', async () => {
    const db = makeDb();
    seedServer(db, 'srv-1', false);
    markConfigured(db, 'srv-1');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { executor } = fakeExecutor({ readFileError: new Error('ENOENT') });
    currentExecutor = executor;
    expect(await harvestAgentReports({ db, resolvePrivateKey })).toEqual([]);

    const { executor: garbled } = fakeExecutor({ readFileResult: '{truncated' });
    currentExecutor = garbled;
    expect(await harvestAgentReports({ db, resolvePrivateKey })).toEqual([]);
    warn.mockRestore();
  });

  it('ненастроенный сервер не трогается вовсе', async () => {
    const db = makeDb();
    seedServer(db, 'srv-1', false);
    await harvestAgentReports({ db, resolvePrivateKey });
    expect(getExecutorMock).not.toHaveBeenCalled();
  });
});
