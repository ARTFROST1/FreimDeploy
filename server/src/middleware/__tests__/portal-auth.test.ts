import { describe, it, expect, beforeEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import { setPortalApiKey } from '../../services/project-service.js';
import { portalAuthMiddleware } from '../portal-auth.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

function createDb(): DbClient {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedProject(db: DbClient): string {
  db.insert(schema.servers)
    .values({ id: 'srv1', name: 'test', host: '127.0.0.1', sshUser: 'deploy', sshPort: 22 })
    .run();
  const project = db
    .insert(schema.projects)
    .values({
      name: 'demo',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/demo',
      kind: 'static',
      baseDir: '/srv/frostdeploy/demo',
      serviceName: 'demo',
    })
    .returning({ id: schema.projects.id })
    .get();
  return project.id;
}

type Env = { Variables: { db: DbClient } };

function buildApp(db: DbClient) {
  const app = new Hono<Env>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('/projects/:id/*', portalAuthMiddleware);
  app.get('/projects/:id/x', (c) => c.json({ ok: true }));
  return app;
}

describe('portalAuthMiddleware', () => {
  let db: DbClient;
  let projectId: string;
  let app: Hono<Env>;

  beforeEach(() => {
    db = createDb();
    projectId = seedProject(db);
    app = buildApp(db);
  });

  it('allows a valid bearer key for its project', async () => {
    const key = setPortalApiKey(db, projectId);
    const res = await app.request(`/projects/${projectId}/x`, {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('rejects a wrong key with 401', async () => {
    setPortalApiKey(db, projectId);
    const res = await app.request(`/projects/${projectId}/x`, {
      headers: { authorization: 'Bearer wrong-key' },
    });
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects a missing authorization header with 401', async () => {
    setPortalApiKey(db, projectId);
    const res = await app.request(`/projects/${projectId}/x`);
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects an unknown project id with the same uniform 401', async () => {
    const key = setPortalApiKey(db, projectId);
    const res = await app.request(`/projects/does-not-exist/x`, {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('UNAUTHORIZED');
  });
});
