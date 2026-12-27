import { describe, it, expect, beforeEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, projects, deployments } from '@fd/db';
import type { DbClient } from '@fd/db';
import { createProjectsRouter } from '../projects.js';
import { setProjectEnvVars } from '../../services/project-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

/** Enough of WorkerRuntime for GET /:id: nothing deploy-related is exercised. */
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

function seedProject(db: DbClient) {
  db.insert(servers).values({ id: 's1', name: 's1', host: '127.0.0.1', isLocal: true }).run();
  db.insert(projects)
    .values({
      id: 'p1',
      name: 'p1',
      serverId: 's1',
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      baseDir: '/srv/p1',
      serviceName: 'fd-p1',
    })
    .run();
}

const seedDeployment = (
  db: DbClient,
  id: string,
  status: 'success' | 'failed',
  startedAt: string | null,
  finishedAt: string | null,
) =>
  db
    .insert(deployments)
    .values({ id, projectId: 'p1', commitSha: 'abc', status, startedAt, finishedAt })
    .run();

// GET /:id wiring for `envStale`. The predicate itself (env-stale.ts) has its
// own exhaustive unit tests — this only proves the route calls it with the
// right (db, projectId, envUpdatedAt) and surfaces the result on the response.
describe('GET /api/projects/:id — envStale', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    seedProject(db);
  });

  it('is false for a fresh project (env_updated_at never touched)', async () => {
    const app = makeApp(db);
    const res = await app.request('/api/projects/p1');
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.envStale).toBe(false);
  });

  it('is true after setProjectEnvVars bumps the marker, with no deploy yet', async () => {
    setProjectEnvVars(db, 'p1', [{ key: 'FOO', value: 'bar', isSecret: false }]);
    const app = makeApp(db);
    const res = await app.request('/api/projects/p1');
    const body = await res.json();
    expect(body.data.envStale).toBe(true);
  });

  it('is false again once a successful deploy starts after the env write', async () => {
    setProjectEnvVars(db, 'p1', [{ key: 'FOO', value: 'bar', isSecret: false }]);
    // The write above stamped env_updated_at to "now" (real clock). A
    // successful deployment whose started_at is safely in the future of that
    // stamp represents a build that read the current env.
    const future = new Date(Date.now() + 60_000).toISOString();
    const futureFinish = new Date(Date.now() + 120_000).toISOString();
    seedDeployment(db, 'd1', 'success', future, futureFinish);

    const app = makeApp(db);
    const res = await app.request('/api/projects/p1');
    const body = await res.json();
    expect(body.data.envStale).toBe(false);
  });

  it('is true when the env write lands between started_at and finished_at of the last success (F-2)', async () => {
    // A build starts, reads the env moments later, and is still running when
    // the owner saves a change — that change is NOT in the running build even
    // though it predates finished_at.
    const started = new Date(Date.now() - 60_000).toISOString();
    seedDeployment(db, 'd1', 'success', started, null);
    setProjectEnvVars(db, 'p1', [{ key: 'FOO', value: 'bar', isSecret: false }]);
    db.update(deployments)
      .set({ finishedAt: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(deployments.id, 'd1'))
      .run();

    const app = makeApp(db);
    const res = await app.request('/api/projects/p1');
    const body = await res.json();
    expect(body.data.envStale).toBe(true);
  });
});
