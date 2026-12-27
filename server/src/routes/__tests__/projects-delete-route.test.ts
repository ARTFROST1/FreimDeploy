/**
 * `DELETE /api/projects/:id` — the one refusal it makes (task П6, финальное
 * ревью F1): a project that still owns a managed database is a 409, not a
 * cascade.
 *
 * Why that is worth a route test of its own: the FK from `databases` is
 * `on delete cascade`, so the failure mode was silent by construction — the
 * row disappeared, `fdb_<slug>` stayed on the server outside every backup, and
 * the next project with the same name adopted it (`fd-db --create` is
 * idempotent). Nothing in the response would have hinted at any of it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { auditLog, databases, projects, servers, users } from '@fd/db';
import type { DbClient } from '@fd/db';
import { withUser } from '../../__tests__/helpers/auth-context.js';
import { createProjectsRouter } from '../projects.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

/** The project teardown talks to a server; nothing here should reach one. */
const execMock = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
const execShellMock = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 }));

vi.mock('../../lib/executor/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/executor/index.js')>();
  return {
    ...actual,
    getExecutor: async () => ({
      target: 'stub',
      exec: execMock,
      execShell: execShellMock,
      writeFile: async () => {},
      readFile: async () => '',
      fileExists: async () => false,
    }),
  };
});

vi.mock('../../services/caddy-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/caddy-service.js')>();
  return { ...actual, applyServerCaddyConfig: async () => {} };
});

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
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/projects', createProjectsRouter(fakeRuntime()));
  return app;
}

function makeDb(): { db: DbClient; projectId: string } {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers)
    .values({ id: 'srv1', name: 'srv', host: '203.0.113.10', isLocal: false, profile: 'owner' })
    .run();
  // `audit_log.user_id` is a real FK: without the row the entry is silently
  // dropped (recordAudit never throws) and the assertion below would be
  // testing the test, not the route.
  db.insert(users)
    .values({ id: 'test-user-id', username: 'owner', passwordHash: 'x', role: 'owner' })
    .run();
  const project = db
    .insert(projects)
    .values({
      name: 'shop',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/shop',
      kind: 'static',
      baseDir: '/srv/frostdeploy/shop',
      serviceName: 'fd-shop',
    })
    .returning({ id: projects.id })
    .get();
  return { db, projectId: project.id };
}

function seedDatabase(db: DbClient, projectId: string): void {
  db.insert(databases)
    .values({
      projectId,
      serverId: 'srv1',
      slug: 'shop',
      dbName: 'fdb_shop',
      dbUser: 'fdb_shop',
      passwordEnc: 'v1.kid.ciphertext',
      status: 'ready',
    })
    .run();
}

beforeEach(() => {
  execMock.mockReset();
  execShellMock.mockReset();
});

describe('DELETE /api/projects/:id with a managed database', () => {
  it('409s with DATABASE_EXISTS and touches nothing', async () => {
    const { db, projectId } = makeDb();
    seedDatabase(db, projectId);

    const res = await makeApp(db).request(`/api/projects/${projectId}`, { method: 'DELETE' });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error.code).toBe('DATABASE_EXISTS');
    // The message has to name the way out, not just the obstacle.
    expect(String(body.error.message)).toMatch(/fdb_shop/);
    expect(String(body.error.message)).toMatch(/сначала удалите/i);

    // Nothing was torn down on the server, the project is still here, and the
    // journal has no `project.deleted` claiming otherwise.
    expect(execMock).not.toHaveBeenCalled();
    expect(execShellMock).not.toHaveBeenCalled();
    expect(db.select().from(projects).all()).toHaveLength(1);
    expect(db.select().from(auditLog).all()).toEqual([]);
  });

  it('deletes normally once the database is gone', async () => {
    const { db, projectId } = makeDb();
    seedDatabase(db, projectId);
    // What the owner does after the 409: delete the database first.
    db.delete(databases).run();

    const res = await makeApp(db).request(`/api/projects/${projectId}`, { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ deleted: true });
    expect(db.select().from(projects).all()).toEqual([]);
    expect(
      db
        .select()
        .from(auditLog)
        .all()
        .map((r) => r.event),
    ).toEqual(['project.deleted']);
  });

  it('a project that never had one is unaffected', async () => {
    const { db, projectId } = makeDb();
    const res = await makeApp(db).request(`/api/projects/${projectId}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
  });
});
