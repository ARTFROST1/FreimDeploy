/**
 * Review fix-wave 1, I4: attaching or detaching a domain must invalidate
 * that domain's cached certificate result — otherwise `GET /:id/certificates`
 * can keep serving a stale `ok:false` for up to `ERROR_CACHE_TTL_MS` right
 * after the exact moment (attach) an owner is watching the panel for DNS/TLS
 * to come up, or a stale result for a domain that no longer belongs to the
 * project at all (detach).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects, domains } from '@fd/db';
import type { DbClient } from '@fd/db';
import { setSetting } from '../../services/settings-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

vi.mock('../../services/caddy-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../services/caddy-service.js')>(
    '../../services/caddy-service.js',
  );
  return { ...actual, applyServerCaddyConfig: vi.fn(async () => {}) };
});
vi.mock('../../services/proxy-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../services/proxy-service.js')>(
    '../../services/proxy-service.js',
  );
  return { ...actual, getServerIp: vi.fn(async () => '203.0.113.10') };
});

const invalidateCertificateCacheMock = vi.fn<(domain: string) => void>();
vi.mock('../../services/cert-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../services/cert-service.js')>(
    '../../services/cert-service.js',
  );
  return { ...actual, invalidateCertificateCache: invalidateCertificateCacheMock };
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
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/projects', createProjectsRouter(fakeRuntime()));
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  return db;
}

function seedProject(db: DbClient, id: string, name: string) {
  db.insert(projects)
    .values({
      id,
      name,
      serverId: 'local',
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      baseDir: `/srv/frostdeploy/${name}`,
      serviceName: `fd-${name}`,
      status: 'active',
    })
    .run();
}

describe('domain attach/detach invalidates the certificate cache (I4)', () => {
  let db: DbClient;
  let app: Hono<{ Variables: { db: DbClient } }>;

  beforeEach(() => {
    db = makeDb();
    setSetting(db, 'platform_domain', 'sfotk-ai.ru');
    seedProject(db, 'p1', 'shop');
    app = makeApp(db);
    invalidateCertificateCacheMock.mockClear();
  });

  it('PUT /:id/domain invalidates the newly attached domain', async () => {
    const res = await app.request('/api/projects/p1/domain', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'sfotk-ai.online' }),
    });

    expect(res.status).toBe(200);
    expect(invalidateCertificateCacheMock).toHaveBeenCalledWith('sfotk-ai.online');
  });

  it('DELETE /:id/domain invalidates the detached domain', async () => {
    await app.request('/api/projects/p1/domain', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'sfotk-ai.online' }),
    });
    invalidateCertificateCacheMock.mockClear();

    const res = await app.request('/api/projects/p1/domain?domain=sfotk-ai.online', {
      method: 'DELETE',
    });

    expect(res.status).toBe(200);
    expect(invalidateCertificateCacheMock).toHaveBeenCalledWith('sfotk-ai.online');
  });

  it('a rejected attach (address conflict) never invalidates anything', async () => {
    const res = await app.request('/api/projects/p1/domain', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'cms.sfotk-ai.ru' }), // portal address — reserved
    });

    expect(res.status).toBe(409);
    expect(invalidateCertificateCacheMock).not.toHaveBeenCalled();
    expect(db.select().from(domains).all()).toHaveLength(0);
  });
});
