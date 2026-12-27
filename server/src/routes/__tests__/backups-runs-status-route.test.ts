import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, jobs, backupRuns } from '@fd/db';
import type { DbClient } from '@fd/db';
import { createBackupsRouter } from '../backups.js';
import { setEncryptedSetting } from '../../services/settings-service.js';
import { repoPasswordSettingKey } from '../../services/backup-provision.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

/**
 * Stage 4, task 5 (docs/superpowers/plans/2026-08-15-backups-stage4-orchestration.md):
 * GET /runs, GET /servers/:id/status, POST /servers/:id/run.
 */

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

function seedServer(db: DbClient, id: string, isLocal = false): void {
  db.insert(servers).values({ id, name: id, host: '203.0.113.10', isLocal }).run();
}

function configureBackup(db: DbClient, serverId: string): void {
  setEncryptedSetting(db, repoPasswordSettingKey(serverId), 'repo-password');
}

function addRun(
  db: DbClient,
  opts: {
    serverId: string;
    instance: 'platform' | 'sites';
    startedAt: string;
    finishedAt?: string | null;
    ok: boolean;
    predeploy?: boolean;
  },
): void {
  db.insert(backupRuns)
    .values({
      serverId: opts.serverId,
      scope: opts.instance,
      instance: opts.instance,
      startedAt: opts.startedAt,
      finishedAt: opts.finishedAt ?? null,
      ok: opts.ok,
      predeploy: opts.predeploy ?? false,
    })
    .run();
}

let db: DbClient;
let runtime: ReturnType<typeof fakeRuntime>;
let app: ReturnType<typeof makeApp>;

beforeEach(() => {
  db = makeDb();
  runtime = fakeRuntime();
  app = makeApp(db, runtime);
});

describe('GET /api/backups/runs', () => {
  it('returns an empty list when there are no runs', async () => {
    const res = await app.request('/api/backups/runs');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: unknown[] };
    expect(body.success).toBe(true);
    expect(body.data).toEqual([]);
  });

  it('lists runs newest-first', async () => {
    seedServer(db, 'srv1', true);
    addRun(db, {
      serverId: 'srv1',
      instance: 'platform',
      startedAt: '2026-08-15T00:00:00Z',
      ok: true,
    });
    addRun(db, {
      serverId: 'srv1',
      instance: 'platform',
      startedAt: '2026-08-15T02:00:00Z',
      ok: false,
    });
    addRun(db, {
      serverId: 'srv1',
      instance: 'platform',
      startedAt: '2026-08-15T01:00:00Z',
      ok: true,
    });

    const res = await app.request('/api/backups/runs');
    const body = (await res.json()) as { data: Array<{ startedAt: string }> };
    expect(body.data.map((r) => r.startedAt)).toEqual([
      '2026-08-15T02:00:00Z',
      '2026-08-15T01:00:00Z',
      '2026-08-15T00:00:00Z',
    ]);
  });

  it('does not leak manifestJson in the response shape', async () => {
    seedServer(db, 'srv1', true);
    addRun(db, {
      serverId: 'srv1',
      instance: 'platform',
      startedAt: '2026-08-15T00:00:00Z',
      ok: true,
    });

    const res = await app.request('/api/backups/runs');
    const body = (await res.json()) as { data: Array<Record<string, unknown>> };
    expect(body.data[0]).not.toHaveProperty('manifestJson');
    expect(body.data[0]).toHaveProperty('predeploy');
  });

  it('filters by serverId', async () => {
    seedServer(db, 'srv1', true);
    seedServer(db, 'srv2', false);
    addRun(db, {
      serverId: 'srv1',
      instance: 'platform',
      startedAt: '2026-08-15T00:00:00Z',
      ok: true,
    });
    addRun(db, {
      serverId: 'srv2',
      instance: 'sites',
      startedAt: '2026-08-15T00:00:00Z',
      ok: true,
    });

    const res = await app.request('/api/backups/runs?serverId=srv1');
    const body = (await res.json()) as { data: Array<{ serverId: string }> };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]!.serverId).toBe('srv1');
  });

  it('filters by scope', async () => {
    seedServer(db, 'srv1', true);
    addRun(db, {
      serverId: 'srv1',
      instance: 'platform',
      startedAt: '2026-08-15T00:00:00Z',
      ok: true,
    });
    addRun(db, {
      serverId: 'srv1',
      instance: 'sites',
      startedAt: '2026-08-15T00:00:01Z',
      ok: true,
    });

    const res = await app.request('/api/backups/runs?scope=sites');
    const body = (await res.json()) as { data: Array<{ scope: string }> };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]!.scope).toBe('sites');
  });

  it('caps limit at 200 and defaults to 50', async () => {
    const tooMany = await app.request('/api/backups/runs?limit=500');
    expect(tooMany.status).toBe(400);

    const bad = await app.request('/api/backups/runs?limit=0');
    expect(bad.status).toBe(400);
  });

  it('respects a valid limit', async () => {
    seedServer(db, 'srv1', true);
    for (let i = 0; i < 5; i++) {
      addRun(db, {
        serverId: 'srv1',
        instance: 'platform',
        startedAt: `2026-08-15T00:0${i}:00Z`,
        ok: true,
      });
    }
    const res = await app.request('/api/backups/runs?limit=2');
    const body = (await res.json()) as { data: unknown[] };
    expect(body.data).toHaveLength(2);
  });
});

describe('GET /api/backups/servers/:id/status', () => {
  it('404s for an unknown server', async () => {
    const res = await app.request('/api/backups/servers/nope/status');
    expect(res.status).toBe(404);
  });

  it('reports not configured, no instances, for a server that was never provisioned', async () => {
    seedServer(db, 'srv1', false);
    const res = await app.request('/api/backups/servers/srv1/status');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { configured: boolean; instances: unknown[] };
    };
    expect(body.data.configured).toBe(false);
    expect(body.data.instances).toEqual([]);
  });

  it('reports the expected instance with nulls when configured but never run', async () => {
    seedServer(db, 'srv1', false);
    configureBackup(db, 'srv1');

    const res = await app.request('/api/backups/servers/srv1/status');
    const body = (await res.json()) as {
      data: {
        configured: boolean;
        instances: Array<{
          instance: string;
          lastRun: unknown;
          lastSuccess: unknown;
          ageSeconds: unknown;
        }>;
      };
    };
    expect(body.data.configured).toBe(true);
    expect(body.data.instances).toHaveLength(1);
    expect(body.data.instances[0]!.instance).toBe('sites');
    expect(body.data.instances[0]!.lastRun).toBeNull();
    expect(body.data.instances[0]!.lastSuccess).toBeNull();
    expect(body.data.instances[0]!.ageSeconds).toBeNull();
  });

  it('uses the platform instance for a local server', async () => {
    seedServer(db, 'srv1', true);
    configureBackup(db, 'srv1');

    const res = await app.request('/api/backups/servers/srv1/status');
    const body = (await res.json()) as { data: { instances: Array<{ instance: string }> } };
    expect(body.data.instances[0]!.instance).toBe('platform');
  });

  it('reports the last run and last SUCCESSFUL run separately, with a computed age', async () => {
    seedServer(db, 'srv1', true);
    configureBackup(db, 'srv1');

    const oneHourAgo = new Date(Date.now() - 3600_000).toISOString();
    addRun(db, {
      serverId: 'srv1',
      instance: 'platform',
      startedAt: oneHourAgo,
      finishedAt: oneHourAgo,
      ok: true,
    });
    // Most recent run failed — lastRun should reflect it, lastSuccess should not.
    const now = new Date().toISOString();
    addRun(db, {
      serverId: 'srv1',
      instance: 'platform',
      startedAt: now,
      finishedAt: now,
      ok: false,
    });

    const res = await app.request('/api/backups/servers/srv1/status');
    const body = (await res.json()) as {
      data: {
        instances: Array<{
          lastRun: { ok: boolean; startedAt: string };
          lastSuccess: { ok: boolean; startedAt: string };
          ageSeconds: number;
        }>;
      };
    };
    const instance = body.data.instances[0]!;
    expect(instance.lastRun.ok).toBe(false);
    expect(instance.lastRun.startedAt).toBe(now);
    expect(instance.lastSuccess.ok).toBe(true);
    expect(instance.lastSuccess.startedAt).toBe(oneHourAgo);
    expect(instance.ageSeconds).toBeGreaterThanOrEqual(3595);
    expect(instance.ageSeconds).toBeLessThanOrEqual(3610);
  });
});

describe('POST /api/backups/servers/:id/run', () => {
  it('404s for an unknown server', async () => {
    const res = await app.request('/api/backups/servers/nope/run', { method: 'POST' });
    expect(res.status).toBe(404);
  });

  it('400s when backup was never configured for the server', async () => {
    seedServer(db, 'srv1', false);
    const res = await app.request('/api/backups/servers/srv1/run', { method: 'POST' });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('NOT_CONFIGURED');
  });

  it('enqueues a backup job, wakes the worker, and reports the instance', async () => {
    seedServer(db, 'srv1', false);
    configureBackup(db, 'srv1');

    const res = await app.request('/api/backups/servers/srv1/run', { method: 'POST' });
    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      data: { jobId: string; coalesced: boolean; instance: string };
    };
    expect(body.data.coalesced).toBe(false);
    expect(body.data.instance).toBe('sites');

    const rows = db.select().from(jobs).where(eq(jobs.type, 'backup')).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(body.data.jobId);
    expect(runtime.controller.wake).toHaveBeenCalledTimes(1);
  });

  it('coalesces a second on-demand run while the first is still queued', async () => {
    seedServer(db, 'srv1', true);
    configureBackup(db, 'srv1');

    const first = await app.request('/api/backups/servers/srv1/run', { method: 'POST' });
    const firstBody = (await first.json()) as { data: { jobId: string } };

    const second = await app.request('/api/backups/servers/srv1/run', { method: 'POST' });
    const secondBody = (await second.json()) as { data: { jobId: string; coalesced: boolean } };

    expect(secondBody.data.coalesced).toBe(true);
    expect(secondBody.data.jobId).toBe(firstBody.data.jobId);

    // srv1 is local → one job per instance (platform + sites, BKP-F2); the
    // second request coalesces onto BOTH of them rather than adding more.
    const rows = db.select().from(jobs).where(eq(jobs.type, 'backup')).all();
    expect(rows).toHaveLength(2);
    expect(
      rows.map((r) => (JSON.parse(r.payload) as { instance: string }).instance).sort(),
    ).toEqual(['platform', 'sites']);
  });

  it('a local server queues both layers in one click, reporting each in `queued`', async () => {
    seedServer(db, 'srv-local', true);
    configureBackup(db, 'srv-local');

    const res = await app.request('/api/backups/servers/srv-local/run', { method: 'POST' });
    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      data: { queued: Array<{ instance: string; jobId: string; coalesced: boolean }> };
    };

    expect(body.data.queued.map((q) => q.instance)).toEqual(['platform', 'sites']);
    expect(new Set(body.data.queued.map((q) => q.jobId)).size).toBe(2);
  });
});
