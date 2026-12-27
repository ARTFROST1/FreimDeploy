import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects, services } from '@fd/db';
import type { DbClient } from '@fd/db';
import { setProjectEnvVars } from '../../services/project-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

// The route delegates the actual GitHub fetch to detector-service.js's
// githubRepoReader — stubbed here (house pattern, see
// projects-detect-services-route.test.ts) so these tests never hit the
// network and can drive every best-effort failure mode deterministically.
const readMock = vi.fn<(path: string) => Promise<string | null>>();

vi.mock('../../services/detector-service.js', async () => {
  const actual = await vi.importActual<object>('../../services/detector-service.js');
  return {
    ...actual,
    githubRepoReader: () => ({
      read: (path: string) => readMock(path),
      exists: async () => false,
      list: async () => [],
    }),
  };
});

const { createProjectsRouter } = await import('../projects.js');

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

let projectSeq = 0;

/** Ensures the shared 's1' server row exists, then inserts a fresh project on it. */
function seedProject(db: DbClient): string {
  db.insert(servers)
    .values({ id: 's1', name: 's1', host: '127.0.0.1', isLocal: true })
    .onConflictDoNothing()
    .run();
  projectSeq += 1;
  const project = db
    .insert(projects)
    .values({
      name: `demo-${projectSeq}`,
      serverId: 's1',
      repoUrl: 'https://github.com/acme/demo',
      branch: 'main',
      kind: 'node',
      baseDir: `/srv/frostdeploy/demo-${projectSeq}`,
      serviceName: `fd-demo-${projectSeq}`,
    })
    .returning({ id: projects.id })
    .get();
  return project.id;
}

function insertService(db: DbClient, projectId: string, name = 'app'): string {
  const row = db
    .insert(services)
    .values({
      projectId,
      serverId: 's1',
      name,
      runtime: 'node',
      serviceName: `fd-demo-${name}`,
    })
    .returning({ id: services.id })
    .get();
  return row.id;
}

beforeEach(() => {
  readMock.mockReset();
});

describe('GET /api/projects/:id/env/preview', () => {
  it('404s when the project does not exist', async () => {
    const db = makeDb();
    const app = makeApp(db);

    const res = await app.request('/api/projects/nonexistent/env/preview');
    expect(res.status).toBe(404);
  });

  it('404s for a serviceId belonging to another project', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const projectId = seedProject(db);
    const otherProjectId = seedProject(db); // second project on the same server
    const foreignServiceId = insertService(db, otherProjectId);

    readMock.mockResolvedValue(null); // file irrelevant here — should 404 before reading it

    const res = await app.request(
      `/api/projects/${projectId}/env/preview?serviceId=${foreignServiceId}`,
    );
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error.message).toBe('Service not found');
  });

  it('returns 200 with panel vars when frostdeploy.json is unavailable (missing file)', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const projectId = seedProject(db);
    const serviceId = insertService(db, projectId);

    setProjectEnvVars(db, projectId, [{ key: 'SHARED_KEY', value: 'shared-val', isSecret: false }]);
    setProjectEnvVars(
      db,
      projectId,
      [{ key: 'OWN_KEY', value: 'own-val', isSecret: false }],
      serviceId,
    );

    readMock.mockResolvedValue(null); // frostdeploy.json 404s

    const res = await app.request(`/api/projects/${projectId}/env/preview?serviceId=${serviceId}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.file).toEqual({
      available: false,
      warning: expect.any(String),
      reason: 'absent',
    });
    expect(body.data.vars).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'SHARED_KEY', value: 'shared-val', source: 'project' }),
        expect.objectContaining({ key: 'OWN_KEY', value: 'own-val', source: 'service' }),
      ]),
    );
  });

  it('never leaks a decrypted secret — the value stays the mask', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const projectId = seedProject(db);

    setProjectEnvVars(db, projectId, [
      { key: 'DB_PASSWORD', value: 'super-secret-value', isSecret: true },
    ]);

    readMock.mockResolvedValue(null);

    const res = await app.request(`/api/projects/${projectId}/env/preview`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const secretVar = body.data.vars.find((v: { key: string }) => v.key === 'DB_PASSWORD');
    expect(secretVar.value).toBe('••••••••');
    expect(secretVar.value).not.toContain('super-secret-value');
    expect(JSON.stringify(body)).not.toContain('super-secret-value');
  });

  it('returns file.available:true and merges run.env when frostdeploy.json parses cleanly', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const projectId = seedProject(db);
    const serviceId = insertService(db, projectId);

    readMock.mockResolvedValue(
      JSON.stringify({
        services: [
          {
            name: 'app',
            runtime: 'node',
            run: { command: 'node index.js', env: { FROM_FILE: 'file-default' } },
          },
        ],
      }),
    );

    const res = await app.request(`/api/projects/${projectId}/env/preview?serviceId=${serviceId}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.file).toEqual({ available: true, warning: null, reason: null });
    expect(body.data.vars).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'FROM_FILE',
          value: 'file-default',
          source: 'frostdeploy.json',
        }),
      ]),
    );
  });

  it('degrades to file.available:false, never a 500, on a malformed frostdeploy.json', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const projectId = seedProject(db);

    readMock.mockResolvedValue('{ not: valid json');

    const res = await app.request(`/api/projects/${projectId}/env/preview`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.file.available).toBe(false);
    expect(body.data.file.warning).toEqual(expect.any(String));
    expect(body.data.file.reason).toBe('unreadable');
  });

  it('degrades to file.available:false, never a 500, on a GitHub network error', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const projectId = seedProject(db);

    readMock.mockRejectedValue(new Error('fetch failed'));

    const res = await app.request(`/api/projects/${projectId}/env/preview`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.file.available).toBe(false);
    expect(body.data.file.warning).toEqual(expect.any(String));
    expect(body.data.file.reason).toBe('unreadable');
  });

  it('an absent frostdeploy.json is reason:absent, distinct from a real read failure', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const projectId = seedProject(db);

    readMock.mockResolvedValue(null); // 404 — no frostdeploy.json in the repo

    const res = await app.request(`/api/projects/${projectId}/env/preview`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.file.available).toBe(false);
    expect(body.data.file.reason).toBe('absent');
  });

  it('a silent (no services[]) frostdeploy.json only gives its top-level run.env to the primary (first) db service — not to a second db-driven service', async () => {
    // Ground truth: resolveServices' DB-driven multi path (frostdeploy-
    // config.ts, no file services[] + >1 db row) hands the top-level
    // run.env to dbServices[0] alone; every other row's fileEnv is
    // hardcoded {} via resolveKeptDbRow. The preview must mirror that or it
    // lies about what a second wizard-created service (e.g. telegram-bot)
    // actually receives at deploy time.
    const db = makeDb();
    const app = makeApp(db);
    const projectId = seedProject(db);
    const primaryId = insertService(db, projectId, 'app');
    const secondaryId = insertService(db, projectId, 'telegram-bot');

    readMock.mockResolvedValue(
      JSON.stringify({
        kind: 'node',
        run: { command: 'node index.js', env: { DATA_DIR: '/srv/data' } },
      }),
    );

    const primaryRes = await app.request(
      `/api/projects/${projectId}/env/preview?serviceId=${primaryId}`,
    );
    const primaryBody = await primaryRes.json();
    expect(primaryBody.data.vars).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'DATA_DIR',
          value: '/srv/data',
          source: 'frostdeploy.json',
        }),
      ]),
    );

    const secondaryRes = await app.request(
      `/api/projects/${projectId}/env/preview?serviceId=${secondaryId}`,
    );
    const secondaryBody = await secondaryRes.json();
    expect(
      secondaryBody.data.vars.find((v: { key: string }) => v.key === 'DATA_DIR'),
    ).toBeUndefined();
  });
});
