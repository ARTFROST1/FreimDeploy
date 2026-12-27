import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { jobs, servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { BackupJobView } from '@fd/shared';

/**
 * GET /api/backups/jobs/active и /jobs/:id — точка наблюдения UI за живыми
 * джобами бэкапа/восстановления (ROADMAP §6.17 п.16). Появилась после живого
 * BKP-16: backup_runs/restore_runs пишутся одной вставкой в конце, и между
 * «поставлено в очередь» и финальной строкой поллить было нечего — о провале
 * restore владелец узнал из journalctl.
 *
 * enqueueRestore/enqueueBackup — НАСТОЯЩИЕ (они только пишут строку jobs);
 * стадия работающего restore мокается: она живёт в in-memory реестре
 * backup-restore.ts и снаружи процесса воркера недостижима для теста.
 */

vi.mock('../../services/backup-restore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/backup-restore.js')>();
  return { ...actual, getActiveRestoreStage: vi.fn(() => null) };
});

import { enqueueRestore, getActiveRestoreStage } from '../../services/backup-restore.js';
import { enqueueBackup } from '../../services/backup-orchestrator.js';
import { createBackupsRouter } from '../backups.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function fakeRuntime() {
  return {
    controller: { wake: vi.fn() },
    bus: { subscribe: () => () => {}, emit: () => {} },
    deps: {},
  };
}

function makeApp(db: DbClient, runtime: ReturnType<typeof fakeRuntime>) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  // Task П4: these mount a single router without the real middleware stack, so
  // nothing would put a caller on the context and every `requirePermission`
  // gate would answer 403 — correct fail-closed behaviour, hence the explicit
  // owner here. Role-specific refusals are covered by permissions.test.ts.
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/backups', createBackupsRouter(runtime as never));
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

let db: DbClient;
let app: ReturnType<typeof makeApp>;

// Миграция 0005 сеет локальный сервер сама — свой создавать нельзя (UNIQUE name).
const LOCAL = 'localsrv00000001';

beforeEach(() => {
  vi.clearAllMocks();
  db = makeDb();
  db.insert(servers)
    .values({ id: 'srv-2', name: 'remote', host: '203.0.113.7', isLocal: false })
    .run();
  app = makeApp(db, fakeRuntime());
});

async function getJson<T>(path: string): Promise<{ status: number; data: T }> {
  const res = await app.request(path);
  const body = (await res.json()) as { data: T };
  return { status: res.status, data: body.data };
}

describe('GET /api/backups/jobs/active', () => {
  it('отдаёт queued бэкап и restore с развёрнутым payload, старые первыми', async () => {
    enqueueBackup(db, { serverId: LOCAL, instance: 'sites' });
    enqueueRestore(db, {
      sourceServerId: LOCAL,
      targetServerId: LOCAL,
      projectSlug: 'astro-starter',
      subpath: 'data/notes.txt',
      snapshotId: 'cef99c95deadbeef',
    });

    const { status, data } = await getJson<BackupJobView[]>('/api/backups/jobs/active');
    expect(status).toBe(200);
    expect(data).toHaveLength(2);

    const [backup, restore] = data;
    expect(backup).toMatchObject({
      type: 'backup',
      status: 'queued',
      serverId: LOCAL,
      instance: 'sites',
      projectSlug: null,
      stage: null,
    });
    expect(restore).toMatchObject({
      type: 'restore',
      status: 'queued',
      serverId: LOCAL,
      projectSlug: 'astro-starter',
      subpath: 'data/notes.txt',
      snapshotId: 'cef99c95deadbeef',
      instance: null,
      // Очередь ещё не взяла джобу — стадии нет даже при живом реестре.
      stage: null,
    });
  });

  it('терминальные джобы в active не попадают; ?serverId= фильтрует', async () => {
    const { jobId: done } = enqueueBackup(db, { serverId: LOCAL, instance: 'platform' });
    db.update(jobs).set({ status: 'success' }).where(eq(jobs.id, done)).run();
    enqueueBackup(db, { serverId: 'srv-2', instance: 'sites' });

    const all = await getJson<BackupJobView[]>('/api/backups/jobs/active');
    expect(all.data.map((j) => j.serverId)).toEqual(['srv-2']);

    const filtered = await getJson<BackupJobView[]>(`/api/backups/jobs/active?serverId=${LOCAL}`);
    expect(filtered.data).toEqual([]);
  });

  it('у running-restore стадия берётся из реестра backup-restore', async () => {
    const { jobId } = enqueueRestore(db, {
      sourceServerId: LOCAL,
      targetServerId: LOCAL,
      projectSlug: 'astro-starter',
      snapshotId: 'cef99c95deadbeef',
    });
    db.update(jobs).set({ status: 'running' }).where(eq(jobs.id, jobId)).run();
    vi.mocked(getActiveRestoreStage).mockReturnValue('transport');

    const { data } = await getJson<BackupJobView[]>('/api/backups/jobs/active');
    expect(data[0]?.stage).toBe('transport');
  });
});

describe('GET /api/backups/jobs/:id', () => {
  it('терминальная джоба доступна по id с ошибкой — UI показывает исход тостом', async () => {
    const { jobId } = enqueueRestore(db, {
      sourceServerId: LOCAL,
      targetServerId: LOCAL,
      projectSlug: 'astro-starter',
      snapshotId: 'cef99c95deadbeef',
    });
    db.update(jobs)
      .set({ status: 'failed', error: 'restore failed at apply: project does not exist' })
      .where(eq(jobs.id, jobId))
      .run();

    const { status, data } = await getJson<BackupJobView>(`/api/backups/jobs/${jobId}`);
    expect(status).toBe(200);
    expect(data).toMatchObject({
      id: jobId,
      type: 'restore',
      status: 'failed',
      error: 'restore failed at apply: project does not exist',
      stage: null,
    });
  });

  it('джобы других типов наружу не выдаются: деплой по id — 404, как и незнакомый id', async () => {
    const row = db
      .insert(jobs)
      .values({ type: 'deploy', serverId: LOCAL, payload: '{}', status: 'queued' })
      .returning({ id: jobs.id })
      .get();

    expect((await app.request(`/api/backups/jobs/${row.id}`)).status).toBe(404);
    expect((await app.request('/api/backups/jobs/no-such-job')).status).toBe(404);
  });
});
