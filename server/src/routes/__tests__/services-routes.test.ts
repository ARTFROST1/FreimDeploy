import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, projects, services } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Executor } from '../../lib/executor/index.js';
import { createProjectsRouter } from '../projects.js';
import { setSetting } from '../../services/settings-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

// service-service (which DELETE /:id/services/:serviceId wraps) shells out to
// remove the systemd unit on owner servers — stub the executor exactly like
// service-service.test.ts so this never shells out for real.
const execShellMock = vi.fn<Executor['execShell']>(async () => ({
  stdout: '',
  stderr: '',
  exitCode: 0,
}));
const fakeExecutor: Executor = {
  target: 'fake',
  exec: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
  execShell: execShellMock,
  writeFile: vi.fn(async () => {}),
  readFile: vi.fn(async () => ''),
  fileExists: vi.fn(async () => true),
};
const getExecutorMock = vi.fn(async () => fakeExecutor);

vi.mock('../../lib/executor/index.js', async () => {
  const actual = await vi.importActual<object>('../../lib/executor/index.js');
  return {
    ...actual,
    getExecutor: (...args: unknown[]) => getExecutorMock(...(args as [])),
  };
});

/** Enough of WorkerRuntime for these routes: nothing deploy-related is exercised. */
function fakeRuntime() {
  return {
    bus: { subscribe: () => () => {}, emit: () => {} },
    controller: { wake: () => {} },
  } as never;
}

function makeApp(db: DbClient) {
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
  app.route('/api/projects', createProjectsRouter(fakeRuntime()));
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedProject(
  db: DbClient,
  opts: { serverId?: string; profile?: 'owner' | 'guest'; name?: string } = {},
): { projectId: string; serverId: string } {
  const serverId = opts.serverId ?? 'srv1';
  db.insert(servers)
    .values({
      id: serverId,
      name: serverId,
      host: '203.0.113.10',
      isLocal: false,
      profile: opts.profile ?? 'owner',
    })
    .run();
  const project = db
    .insert(projects)
    .values({
      name: opts.name ?? 'demo',
      serverId,
      repoUrl: 'https://github.com/acme/demo',
      kind: 'node',
      baseDir: '/srv/frostdeploy/demo',
      serviceName: 'fd-demo',
    })
    .returning({ id: projects.id })
    .get();
  return { projectId: project.id, serverId };
}

/** Inserts a services row directly (bypassing the create route) for fixtures. */
function insertService(
  db: DbClient,
  projectId: string,
  serverId: string,
  overrides: Partial<typeof services.$inferInsert> = {},
) {
  return db
    .insert(services)
    .values({
      projectId,
      serverId,
      name: 'app',
      runtime: 'node',
      serviceName: 'fd-demo',
      ...overrides,
    })
    .returning()
    .get();
}

beforeEach(() => {
  execShellMock.mockClear();
  getExecutorMock.mockClear();
  (fakeExecutor.exec as unknown as ReturnType<typeof vi.fn>).mockClear();
});

describe('GET /api/projects/:id/services', () => {
  it('returns the backfilled/app service for a legacy-shaped project', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/services`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({ name: 'app', serviceName: 'fd-demo' });
    expect(body.data[0].serverId).toBeUndefined();
  });

  it('404s for an unknown project', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const res = await app.request('/api/projects/does-not-exist/services');
    expect(res.status).toBe(404);
  });
});

describe('POST /api/projects/:id/services', () => {
  it('creates a service and returns 201', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db, { name: 'shop' });
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-shop' });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/services`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'api', runtime: 'node' }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({ name: 'api', runtime: 'node', serviceName: 'fd-shop-api' });
    expect(body.data.serverId).toBeUndefined();
  });

  it('400s for a name that fails the slug regex', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId);
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/services`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Not_Valid', runtime: 'node' }),
    });
    expect(res.status).toBe(400);
  });

  it('409s for a duplicate name within the project, with a readable message', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'api' });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/services`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'api', runtime: 'node' }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.message).toMatch(/already exists/);
  });

  it('400s past the limit of 10 services, with a readable message', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    for (let i = 0; i < 10; i++) {
      insertService(db, projectId, serverId, { name: `svc${i}`, serviceName: `fd-demo-svc${i}` });
    }
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/services`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'svc10', runtime: 'node' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.message).toMatch(/maximum of 10/);
  });

  it('404s for an unknown project', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const res = await app.request('/api/projects/does-not-exist/services', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'api', runtime: 'node' }),
    });
    expect(res.status).toBe(404);
  });
});

describe('service domain validation + uniqueness + reserved-host guard (I-2)', () => {
  function postService(app: ReturnType<typeof makeApp>, projectId: string, body: unknown) {
    return app.request(`/api/projects/${projectId}/services`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('400s a malformed/unroutable service domain (schema regex + alpha-TLD)', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const app = makeApp(db);

    for (const bad of ['not_a_domain', 'nodot', '10.0.0.5', 'trailing-.com']) {
      const res = await postService(app, projectId, { name: 'api', runtime: 'node', domain: bad });
      expect(res.status, bad).toBe(400);
    }
  });

  it('409s a domain already used by another service, project, or the domains table', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    // Another service already owns this domain.
    insertService(db, projectId, serverId, {
      name: 'taken',
      serviceName: 'fd-demo-taken',
      domain: 'api.example.com',
    });
    const app = makeApp(db);

    const res = await postService(app, projectId, {
      name: 'api',
      runtime: 'node',
      domain: 'api.example.com',
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error.message).toMatch(/занят/i);

    // A project's legacy projects.domain also blocks it.
    db.update(projects)
      .set({ domain: 'legacy.example.com' })
      .where(eq(projects.id, projectId))
      .run();
    const res2 = await postService(app, projectId, {
      name: 'api2',
      runtime: 'node',
      domain: 'legacy.example.com',
    });
    expect(res2.status).toBe(409);
  });

  it('409s the reserved panel host and cms.<platform_domain>', async () => {
    const db = makeDb();
    setSetting(db, 'platform_domain', 'obrazz-ai.ru');
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const app = makeApp(db);

    const panel = await postService(app, projectId, {
      name: 'p',
      runtime: 'node',
      domain: 'obrazz-ai.ru',
    });
    expect(panel.status).toBe(409);
    expect((await panel.json()).error.message).toMatch(/панел/i);

    const portal = await postService(app, projectId, {
      name: 'q',
      runtime: 'node',
      domain: 'cms.obrazz-ai.ru',
    });
    expect(portal.status).toBe(409);
    expect((await portal.json()).error.message).toMatch(/портал|CMS/i);
  });

  it('201s a valid, free domain', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const app = makeApp(db);

    const res = await postService(app, projectId, {
      name: 'api',
      runtime: 'node',
      domain: 'api.example.com',
    });
    expect(res.status).toBe(201);
    expect((await res.json()).data.domain).toBe('api.example.com');
  });

  it('lets a PATCH re-save a service’s own unchanged domain (no self-collision)', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, {
      name: 'api',
      serviceName: 'fd-demo-api',
      domain: 'api.example.com',
    });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/services/${svc.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'api.example.com', rootDir: 'apps/api' }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).data.rootDir).toBe('apps/api');
  });
});

describe('service outputDir validation (I-3)', () => {
  it('400s a traversal outputDir and accepts safe values', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const app = makeApp(db);

    const bad = await app.request(`/api/projects/${projectId}/services`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'api', runtime: 'static', outputDir: '../../etc' }),
    });
    expect(bad.status).toBe(400);

    for (const good of ['dist', 'apps/web/build']) {
      const res = await app.request(`/api/projects/${projectId}/services`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `svc-${good.replace(/\//g, '-')}`,
          runtime: 'static',
          outputDir: good,
        }),
      });
      expect(res.status, good).toBe(201);
      expect((await res.json()).data.outputDir).toBe(good);
    }
  });
});

describe('service runtime/role coherence (rc.17)', () => {
  it('400s static+worker, worker+healthcheckPath, worker+domain; accepts coherent combos', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const app = makeApp(db);

    const post = (body: Record<string, unknown>) =>
      app.request(`/api/projects/${projectId}/services`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    expect((await post({ name: 'w1', runtime: 'static', role: 'worker' })).status).toBe(400);
    expect(
      (await post({ name: 'w2', runtime: 'python', role: 'worker', healthcheckPath: '/health' }))
        .status,
    ).toBe(400);
    expect(
      (await post({ name: 'w3', runtime: 'python', role: 'worker', domain: 'bot.example.com' }))
        .status,
    ).toBe(400);

    // coherent: python worker with no healthcheck/domain, and a static web service
    expect((await post({ name: 'bot', runtime: 'python', role: 'worker' })).status).toBe(201);
    expect((await post({ name: 'site', runtime: 'static', role: 'web' })).status).toBe(201);
  });
});

describe('PATCH /api/projects/:id/services/:serviceId', () => {
  it('patches patchable fields', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, { name: 'api', serviceName: 'fd-demo-api' });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/services/${svc.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rootDir: 'apps/api', domain: 'api.example.com' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({ rootDir: 'apps/api', domain: 'api.example.com' });
  });

  it('400s when the payload contains an immutable field (name/runtime/role)', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, { name: 'api' });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/services/${svc.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'renamed' }),
    });
    expect(res.status).toBe(400);
  });

  it('404s for a service that belongs to a different project', async () => {
    const db = makeDb();
    const { projectId: p1, serverId: s1 } = seedProject(db, { name: 'shop' });
    const { projectId: p2, serverId: s2 } = seedProject(db, { serverId: 'srv2', name: 'blog' });
    insertService(db, p1, s1, { name: 'app', serviceName: 'fd-shop' });
    const otherSvc = insertService(db, p2, s2, { name: 'app', serviceName: 'fd-blog' });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${p1}/services/${otherSvc.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'x.test' }),
    });
    expect(res.status).toBe(404);
  });

  it('404s for an unknown serviceId', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId);
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/services/does-not-exist`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'x.test' }),
    });
    expect(res.status).toBe(404);
  });
});

describe('DELETE /api/projects/:id/services/:serviceId', () => {
  it('400s deleting the last service of a project', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const only = insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/services/${only.id}`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.message).toMatch(/last service/i);
  });

  it('removes a non-last service (executor stubbed) and drops the row', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const worker = insertService(db, projectId, serverId, {
      name: 'worker',
      runtime: 'node',
      serviceName: 'fd-demo-worker',
    });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/services/${worker.id}`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(getExecutorMock).toHaveBeenCalledTimes(1);
    // removeUnit is argv-form now (sudo fd-install-unit --remove <name>).
    expect((fakeExecutor.exec as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1]).toEqual([
      '/usr/local/lib/frostdeploy/fd-install-unit',
      '--remove',
      'fd-demo-worker',
    ]);

    const remaining = await app.request(`/api/projects/${projectId}/services`);
    const remainingBody = await remaining.json();
    expect(remainingBody.data.map((s: { name: string }) => s.name)).toEqual(['app']);
  });

  it('404s for a service that belongs to a different project', async () => {
    const db = makeDb();
    const { projectId: p1, serverId: s1 } = seedProject(db, { name: 'shop' });
    const { projectId: p2, serverId: s2 } = seedProject(db, { serverId: 'srv2', name: 'blog' });
    insertService(db, p1, s1, { name: 'app', serviceName: 'fd-shop' });
    insertService(db, p1, s1, { name: 'worker', serviceName: 'fd-shop-worker' });
    const otherSvc = insertService(db, p2, s2, { name: 'app', serviceName: 'fd-blog' });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${p1}/services/${otherSvc.id}`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(404);
    expect(getExecutorMock).not.toHaveBeenCalled();
  });
});

describe('GET /api/projects/:id/services/:serviceId/unit-status', () => {
  it('returns the unit snapshot for an owner-server process service', async () => {
    const execMock = fakeExecutor.exec as unknown as ReturnType<typeof vi.fn>;
    execMock.mockResolvedValueOnce({
      stdout:
        'NRestarts=3\nMemoryCurrent=20971520\nActiveState=active\nSubState=running\nActiveEnterTimestamp=Thu 2024-01-01 10:00:00 UTC',
      stderr: '',
      exitCode: 0,
    });
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/services/${svc.id}/unit-status`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toEqual({
      unit: {
        activeState: 'active',
        subState: 'running',
        nRestarts: 3,
        memoryBytes: 20_971_520,
        activeSince: 'Thu 2024-01-01 10:00:00 UTC',
      },
    });
    expect(getExecutorMock).toHaveBeenCalledTimes(1);
  });

  it('returns { unit: null, reason: "static" } for a static service, no executor call', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, {
      name: 'site',
      runtime: 'static',
      serviceName: 'fd-demo-site',
    });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/services/${svc.id}/unit-status`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toEqual({ unit: null, reason: 'static' });
    expect(getExecutorMock).not.toHaveBeenCalled();
  });

  it('returns { unit: null, reason: "guest" } for a guest server, no executor call', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db, { profile: 'guest' });
    const svc = insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/services/${svc.id}/unit-status`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toEqual({ unit: null, reason: 'guest' });
    expect(getExecutorMock).not.toHaveBeenCalled();
  });

  it('502s with a readable message on an executor/connection failure', async () => {
    getExecutorMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED 203.0.113.10:22'));
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/services/${svc.id}/unit-status`);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.message).toMatch(/ECONNREFUSED/);
    expect(body.error.message).not.toMatch(/at\s.+\(.+:\d+:\d+\)/); // no stack trace
  });

  it('404s for a service that belongs to a different project', async () => {
    const db = makeDb();
    const { projectId: p1, serverId: s1 } = seedProject(db, { name: 'shop' });
    const { projectId: p2, serverId: s2 } = seedProject(db, { serverId: 'srv2', name: 'blog' });
    insertService(db, p1, s1, { name: 'app', serviceName: 'fd-shop' });
    const otherSvc = insertService(db, p2, s2, { name: 'app', serviceName: 'fd-blog' });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${p1}/services/${otherSvc.id}/unit-status`);
    expect(res.status).toBe(404);
    expect(getExecutorMock).not.toHaveBeenCalled();
  });

  it('404s for an unknown project', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const res = await app.request(
      '/api/projects/does-not-exist/services/does-not-exist/unit-status',
    );
    expect(res.status).toBe(404);
  });
});

describe('GET /api/projects/:id — services field', () => {
  it('includes the services array in ProjectDetail', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db, { name: 'shop' });
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-shop' });
    insertService(db, projectId, serverId, { name: 'worker', serviceName: 'fd-shop-worker' });
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.services).toHaveLength(2);
    expect(body.data.services.map((s: { name: string }) => s.name)).toEqual(['app', 'worker']);
  });
});

describe('GET/PUT /api/projects/:id/env — service-scoped', () => {
  it('404s when ?serviceId belongs to a different project', async () => {
    const db = makeDb();
    const { projectId: p1, serverId: s1 } = seedProject(db, { name: 'shop' });
    const { projectId: p2, serverId: s2 } = seedProject(db, { serverId: 'srv2', name: 'blog' });
    insertService(db, p1, s1, { name: 'app', serviceName: 'fd-shop' });
    const otherSvc = insertService(db, p2, s2, { name: 'app', serviceName: 'fd-blog' });
    const app = makeApp(db);

    const getRes = await app.request(`/api/projects/${p1}/env?serviceId=${otherSvc.id}`);
    expect(getRes.status).toBe(404);

    const putRes = await app.request(`/api/projects/${p1}/env?serviceId=${otherSvc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([]),
    });
    expect(putRes.status).toBe(404);
  });

  it('404s for a nonexistent serviceId', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId);
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/env?serviceId=does-not-exist`);
    expect(res.status).toBe(404);
  });

  it('sets and gets a service-scoped env var without touching the shared set', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, { name: 'api', serviceName: 'fd-demo-api' });
    const app = makeApp(db);

    // shared var
    await app.request(`/api/projects/${projectId}/env`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ key: 'SHARED', value: 'x', isSecret: false }]),
    });
    // service-scoped var
    const putRes = await app.request(`/api/projects/${projectId}/env?serviceId=${svc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ key: 'API_ONLY', value: 'y', isSecret: false }]),
    });
    expect(putRes.status).toBe(200);

    const scopedRes = await app.request(`/api/projects/${projectId}/env?serviceId=${svc.id}`);
    const scopedBody = await scopedRes.json();
    expect(scopedBody.data.map((v: { key: string }) => v.key).sort()).toEqual([
      'API_ONLY',
      'SHARED',
    ]);

    // unscoped GET still behaves exactly as before — only the shared set
    const unscopedRes = await app.request(`/api/projects/${projectId}/env`);
    const unscopedBody = await unscopedRes.json();
    expect(unscopedBody.data.map((v: { key: string }) => v.key)).toEqual(['SHARED']);
  });

  it('M-2: an empty ?serviceId= is the SHARED scope on both PUT and GET (not a phantom scope)', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const app = makeApp(db);

    // PUT with an empty serviceId must write to the SHARED set, the same set
    // the read path resolves an empty serviceId to. Before the fix `?? null`
    // stored these under service_id='' where the `!serviceId` read never looked.
    const putRes = await app.request(`/api/projects/${projectId}/env?serviceId=`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ key: 'SHARED_VIA_EMPTY', value: 'z', isSecret: false }]),
    });
    expect(putRes.status).toBe(200);

    // A plain (unscoped) GET sees it — proving it landed in shared, not a phantom scope.
    const unscoped = await app.request(`/api/projects/${projectId}/env`);
    expect((await unscoped.json()).data.map((v: { key: string }) => v.key)).toEqual([
      'SHARED_VIA_EMPTY',
    ]);

    // A GET with an empty serviceId resolves to the same shared set.
    const emptyScoped = await app.request(`/api/projects/${projectId}/env?serviceId=`);
    expect((await emptyScoped.json()).data.map((v: { key: string }) => v.key)).toEqual([
      'SHARED_VIA_EMPTY',
    ]);
  });
});

describe('GET /api/projects/:id/env/reveal', () => {
  it('decrypts a saved shared secret that the bulk GET only returns masked', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const app = makeApp(db);

    await app.request(`/api/projects/${projectId}/env`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ key: 'API_TOKEN', value: 'super-secret', isSecret: true }]),
    });

    const bulk = await app.request(`/api/projects/${projectId}/env`);
    expect((await bulk.json()).data[0].value).toBe('••••••••');

    const res = await app.request(`/api/projects/${projectId}/env/reveal?key=API_TOKEN`);
    expect(res.status).toBe(200);
    expect((await res.json()).data.value).toBe('super-secret');
  });

  it('decrypts a service-own secret, scoped exactly like the row was saved', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, { name: 'api', serviceName: 'fd-demo-api' });
    const app = makeApp(db);

    await app.request(`/api/projects/${projectId}/env?serviceId=${svc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ key: 'DB_PASSWORD', value: 'own-secret', isSecret: true }]),
    });

    const res = await app.request(
      `/api/projects/${projectId}/env/reveal?serviceId=${svc.id}&key=DB_PASSWORD`,
    );
    expect(res.status).toBe(200);
    expect((await res.json()).data.value).toBe('own-secret');

    // The same key at the shared scope (unset) doesn't leak the service's value.
    const sharedRes = await app.request(`/api/projects/${projectId}/env/reveal?key=DB_PASSWORD`);
    expect(sharedRes.status).toBe(404);
  });

  it('404s for an unknown key', async () => {
    const db = makeDb();
    const { projectId } = seedProject(db);
    const app = makeApp(db);

    const res = await app.request(`/api/projects/${projectId}/env/reveal?key=NOPE`);
    expect(res.status).toBe(404);
  });

  it('404s when ?serviceId belongs to a different project', async () => {
    const db = makeDb();
    const { projectId: p1, serverId: s1 } = seedProject(db, { name: 'shop' });
    const { projectId: p2, serverId: s2 } = seedProject(db, { serverId: 'srv2', name: 'blog' });
    insertService(db, p1, s1, { name: 'app', serviceName: 'fd-shop' });
    const otherSvc = insertService(db, p2, s2, { name: 'app', serviceName: 'fd-blog' });
    const app = makeApp(db);

    const res = await app.request(
      `/api/projects/${p1}/env/reveal?serviceId=${otherSvc.id}&key=ANY`,
    );
    expect(res.status).toBe(404);
  });
});

/**
 * §9.6: перестановка сервисов через панель. Порядок решает, кто primary, то
 * есть кому достаётся платформенный адрес, — поэтому маршрут обязан
 * переприменить конфиг Caddy (инвариант 1 карты caddy-domains.md).
 */
describe('PUT /api/projects/:id/services/order', () => {
  const order = (app: ReturnType<typeof makeApp>, projectId: string, serviceIds: string[]) =>
    app.request(`/api/projects/${projectId}/services/order`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serviceIds }),
    });

  it('переставляет сервисы и возвращает их новым порядком', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const first = insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const second = insertService(db, projectId, serverId, {
      name: 'api',
      serviceName: 'fd-demo-api',
    });
    const app = makeApp(db);

    const res = await order(app, projectId, [second.id, first.id]);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((s: { name: string }) => s.name)).toEqual(['api', 'app']);
    expect(body.data.map((s: { sortOrder: number }) => s.sortOrder)).toEqual([0, 1]);

    const stored = db.select().from(services).where(eq(services.id, second.id)).get();
    expect(stored?.sortOrder).toBe(0);
  });

  it('400 на неполном списке', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const first = insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    insertService(db, projectId, serverId, { name: 'api', serviceName: 'fd-demo-api' });
    const app = makeApp(db);

    const res = await order(app, projectId, [first.id]);
    expect(res.status).toBe(400);
  });

  it('404 для неизвестного проекта', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const res = await order(app, 'does-not-exist', ['x']);
    expect(res.status).toBe(404);
  });
});
