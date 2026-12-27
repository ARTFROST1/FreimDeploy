import { describe, it, expect, beforeEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { projects, deployments } from '@fd/db';
import type { DbClient } from '@fd/db';
import { createDeploysRouter, selectStreamTarget } from '../deploys.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

/** Enough of WorkerRuntime for the stream route: nothing is enqueued here. */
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
  app.route('/api/projects', createDeploysRouter(fakeRuntime()));
  return app;
}

// The migrations already seed the local server row (0005), so reuse it.
const LOCAL_SERVER = 'localsrv00000001';

function seed(db: DbClient) {
  db.insert(projects)
    .values({
      id: 'p1',
      name: 'site',
      serverId: LOCAL_SERVER,
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      baseDir: '/srv/frostdeploy/site',
      serviceName: 'fd-site',
      status: 'created',
    })
    .run();
}

function addDeploy(db: DbClient, id: string, status: string, error: string | null = null) {
  db.insert(deployments)
    .values({
      id,
      projectId: 'p1',
      commitSha: 'a'.repeat(40),
      status: status as never,
      triggeredBy: 'manual',
      error,
    })
    .run();
}

// A deploy that dies in milliseconds — a missing directory, a bad path — is
// already terminal before the browser opens the stream. Returning 404 there
// left the live console showing "building" over an empty log forever, with the
// real error only visible by navigating into the deploy history and back.
describe('GET /:id/deploy/stream — no active deploy', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    db = drizzle(sqlite, { schema }) as unknown as DbClient;
    migrate(db as never, { migrationsFolder: MIGRATIONS });
    seed(db);
    app = makeApp(db);
  });

  it('streams the last failed deploy instead of 404', async () => {
    addDeploy(db, 'd1', 'failed', 'Read-only file system');

    const res = await app.request('/api/projects/p1/deploy/stream');
    expect(res.status).toBe(200);

    const body = await res.text();
    expect(body).toContain('error');
    expect(body).toContain('Read-only file system');
  });

  it('streams a completed deploy as a terminal success', async () => {
    addDeploy(db, 'd1', 'success');

    const res = await app.request('/api/projects/p1/deploy/stream');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('complete');
  });

  it('still 404s when the project has never deployed', async () => {
    const res = await app.request('/api/projects/p1/deploy/stream');
    expect(res.status).toBe(404);
  });
});

/**
 * §3.9, клиентская половина. Страница КОНКРЕТНОГО деплоя тоже живая (QA F-41),
 * а поток без параметра резолвит цель сама — `selectStreamTarget` берёт самый
 * новый активный. Пока рядом идёт другой деплой того же проекта, это не тот
 * деплой, который открыт: панель показывала бы чужой лог под своим номером.
 */
describe('GET /:id/deploy/stream?deploymentId= — поток именно этого деплоя', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    db = drizzle(sqlite, { schema }) as unknown as DbClient;
    migrate(db as never, { migrationsFolder: MIGRATIONS });
    seed(db);
    app = makeApp(db);
  });

  it('отдаёт названный деплой, а не тот, что выбрал бы selectStreamTarget', async () => {
    addDeploy(db, 'd1', 'failed', 'старая ошибка');
    addDeploy(db, 'd2', 'success');
    expect(selectStreamTarget(db, 'p1')?.id).toBe('d2');

    const res = await app.request('/api/projects/p1/deploy/stream?deploymentId=d1');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('старая ошибка');
  });

  it('404 на деплой чужого проекта — id не даёт доступа мимо проекта', async () => {
    db.insert(projects)
      .values({
        id: 'p2',
        name: 'other',
        serverId: LOCAL_SERVER,
        repoUrl: 'https://github.com/x/z',
        kind: 'static',
        baseDir: '/srv/frostdeploy/other',
        serviceName: 'fd-other',
        status: 'created',
      })
      .run();
    db.insert(deployments)
      .values({
        id: 'foreign',
        projectId: 'p2',
        commitSha: 'b'.repeat(40),
        status: 'success',
        triggeredBy: 'manual',
      })
      .run();

    const res = await app.request('/api/projects/p1/deploy/stream?deploymentId=foreign');
    expect(res.status).toBe(404);
  });

  it('404 на несуществующий id, а не тихая подмена на «последний»', async () => {
    addDeploy(db, 'd1', 'success');
    const res = await app.request('/api/projects/p1/deploy/stream?deploymentId=nope');
    expect(res.status).toBe(404);
  });
});

// Checked directly rather than through the route: an in-flight deploy keeps its
// stream open by design, so a request for one never returns a finished body.
describe('selectStreamTarget', () => {
  let db: DbClient;

  beforeEach(() => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    db = drizzle(sqlite, { schema }) as unknown as DbClient;
    migrate(db as never, { migrationsFolder: MIGRATIONS });
    seed(db);
  });

  it('prefers an in-flight deploy over an older finished one', () => {
    addDeploy(db, 'd1', 'failed', 'older failure');
    addDeploy(db, 'd2', 'queued');
    expect(selectStreamTarget(db, 'p1')?.id).toBe('d2');
  });

  it('falls back to the most recent finished deploy', () => {
    addDeploy(db, 'd1', 'failed', 'boom');
    expect(selectStreamTarget(db, 'p1')?.id).toBe('d1');
  });

  it('returns undefined for a project that has never deployed', () => {
    expect(selectStreamTarget(db, 'p1')).toBeUndefined();
  });
});
