import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { jobs, restoreRuns, servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import { setSetting } from '../../services/settings-service.js';
import { hashPassword } from '../../lib/crypto.js';

/**
 * Stage 7b, task 5 (docs/superpowers/plans/2026-08-16-backups-stage7b-restore.md):
 * GET /servers/:id/snapshots, POST /servers/:id/restore/dry-run,
 * POST /servers/:id/restore, GET /restore/runs.
 *
 * listServerSnapshots / runRestoreDryRun are mocked (they shell out to
 * restic); enqueueRestore stays REAL — the queue row is this test's proof
 * that the restore route actually enqueues.
 */

vi.mock('../../services/backup-restore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/backup-restore.js')>();
  return {
    ...actual,
    listServerSnapshots: vi.fn(async () => [
      { id: 'full-1', shortId: 'short-1', time: '2026-08-15T02:30:00Z', predeploy: false },
      { id: 'full-2', shortId: 'short-2', time: '2026-08-16T02:30:00Z', predeploy: true },
    ]),
    runRestoreDryRun: vi.fn(async () => ({
      files: 3,
      bytes: 1234,
      created: 2,
      overwritten: 1,
      examples: ['data/site.db'],
    })),
  };
});

import { listServerSnapshots, runRestoreDryRun } from '../../services/backup-restore.js';
import { createBackupsRouter } from '../backups.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';
import { ensureOwnerUser } from '../../services/user-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const PASSWORD = 'correct-horse-battery';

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
  app.use('*', withUser({ role: 'owner', id: OWNER_ID }));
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

/** Filled in beforeEach; the mounted app reads it through the closure. */
let OWNER_ID = 'owner-id';
let db: DbClient;
let runtime: ReturnType<typeof fakeRuntime>;
let app: ReturnType<typeof makeApp>;

beforeEach(async () => {
  vi.clearAllMocks();
  db = makeDb();
  runtime = fakeRuntime();
  db.insert(servers).values({ id: 'src-1', name: 'src', host: '203.0.113.1' }).run();
  db.insert(servers).values({ id: 'tgt-1', name: 'tgt', host: '203.0.113.2' }).run();
  const hash = await hashPassword(PASSWORD);
  // Both sides, like the setup wizard: the step-up re-auth on the destructive
  // restore/provision routes checks the CALLER's own row since task П4, while
  // `settings.admin_password_hash` stays as the owner's rollback shadow.
  setSetting(db, 'admin_password_hash', hash);
  // Before makeApp: `withUser` captures the id when the middleware is built.
  OWNER_ID = ensureOwnerUser(db, hash).id;
  app = makeApp(db, runtime);
});

describe('GET /api/backups/servers/:id/snapshots', () => {
  it('404s for an unknown server', async () => {
    const res = await app.request('/api/backups/servers/ghost/snapshots');
    expect(res.status).toBe(404);
  });

  it('returns the mapped snapshot list', async () => {
    const res = await app.request('/api/backups/servers/src-1/snapshots');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ id: string; predeploy: boolean }> };
    expect(body.data).toHaveLength(2);
    expect(body.data[1]).toMatchObject({ id: 'full-2', predeploy: true });
    expect(vi.mocked(listServerSnapshots)).toHaveBeenCalledOnce();
  });
});

describe('POST /api/backups/servers/:id/restore/dry-run', () => {
  it('returns the plan and defaults the target to the source server', async () => {
    const res = await app.request('/api/backups/servers/src-1/restore/dry-run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'abc123', projectSlug: 'les-mubles' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { files: number } };
    expect(body.data.files).toBe(3);
    const call = vi.mocked(runRestoreDryRun).mock.calls[0]!;
    expect(call[1]).toMatchObject({
      sourceServerId: 'src-1',
      targetServerId: 'src-1',
      projectSlug: 'les-mubles',
    });
  });

  it('400s on a flag-smuggling snapshot id', async () => {
    const res = await app.request('/api/backups/servers/src-1/restore/dry-run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: '--target', projectSlug: 'les-mubles' }),
    });
    expect(res.status).toBe(400);
    expect(vi.mocked(runRestoreDryRun)).not.toHaveBeenCalled();
  });
});

describe('POST /api/backups/servers/:id/restore', () => {
  const payload = {
    snapshotId: 'abc123',
    projectSlug: 'les-mubles',
    targetServerId: 'tgt-1',
  };

  it('401s with a wrong password and enqueues nothing', async () => {
    const res = await app.request('/api/backups/servers/src-1/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, password: 'wrong' }),
    });
    expect(res.status).toBe(401);
    expect(db.select().from(jobs).all()).toHaveLength(0);
  });

  it('202s with the right password, enqueues a restore job on the TARGET, wakes the worker', async () => {
    const res = await app.request('/api/backups/servers/src-1/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, password: PASSWORD }),
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { data: { jobId: string } };

    const rows = db.select().from(jobs).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(body.data.jobId);
    expect(rows[0]!.type).toBe('restore');
    expect(rows[0]!.serverId).toBe('tgt-1');
    expect(runtime.controller.wake).toHaveBeenCalled();
  });

  it('404s on an unknown target server', async () => {
    const res = await app.request('/api/backups/servers/src-1/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, targetServerId: 'ghost', password: PASSWORD }),
    });
    expect(res.status).toBe(404);
    expect(db.select().from(jobs).all()).toHaveLength(0);
  });
});

describe('GET /api/backups/restore/runs', () => {
  it('lists newest first', async () => {
    db.insert(restoreRuns)
      .values([
        {
          serverId: 'src-1',
          targetServerId: 'src-1',
          projectSlug: 'a',
          snapshotId: 's1',
          startedAt: '2026-08-15T00:00:00Z',
          ok: true,
        },
        {
          serverId: 'src-1',
          targetServerId: 'tgt-1',
          projectSlug: 'b',
          snapshotId: 's2',
          startedAt: '2026-08-16T00:00:00Z',
          ok: false,
          stageFailed: 'apply',
        },
      ])
      .run();

    const res = await app.request('/api/backups/restore/runs');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ projectSlug: string }> };
    expect(body.data.map((r) => r.projectSlug)).toEqual(['b', 'a']);
  });
});
