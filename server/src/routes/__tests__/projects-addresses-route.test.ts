/**
 * Phase 3, Task 7 (D-P3-4): GET /:id/addresses gains a `services` field —
 * one entry per web/static service with the address it actually answers on.
 * Additive only (Global Constraints — existing fields/shape untouched); the
 * primary service reuses the derived platform address, a non-primary service
 * routes only through its own `services.domain` (mirrors collectServerSites'
 * rule in caddy-service.ts).
 */
import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects, services } from '@fd/db';
import type { DbClient } from '@fd/db';
import { createProjectsRouter } from '../projects.js';
import { setSetting } from '../../services/settings-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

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

function seedProject(db: DbClient, name = 'demo'): { projectId: string; serverId: string } {
  const serverId = 'srv1';
  db.insert(servers)
    .values({ id: serverId, name: serverId, host: '203.0.113.10', isLocal: true })
    .onConflictDoNothing()
    .run();
  const project = db
    .insert(projects)
    .values({
      name,
      serverId,
      repoUrl: 'https://github.com/acme/demo',
      kind: 'node',
      baseDir: `/srv/frostdeploy/${name}`,
      serviceName: `fd-${name}`,
    })
    .returning({ id: projects.id })
    .get();
  return { projectId: project.id, serverId };
}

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

describe('GET /api/projects/:id/addresses — services field (D-P3-4)', () => {
  it('lists the primary service under the platform address and a non-primary service under its own domain', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db, 'multiapp');
    setSetting(db, 'platform_domain', 'example.test');

    insertService(db, projectId, serverId, {
      name: 'web',
      role: 'web',
      serviceName: 'fd-multiapp-web',
    });
    insertService(db, projectId, serverId, {
      name: 'admin',
      role: 'web',
      serviceName: 'fd-multiapp-admin',
      domain: 'admin.example.com',
    });
    insertService(db, projectId, serverId, {
      name: 'bot',
      role: 'worker',
      serviceName: 'fd-multiapp-bot',
    });

    const app = makeApp(db);
    const res = await app.request(`/api/projects/${projectId}/addresses`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { platform: string | null; services: Array<{ name: string; address: string | null }> };
    };

    expect(body.data.platform).toBe('multiapp.example.test');
    // Primary (web, first web/static row) → platform address.
    expect(body.data.services).toContainEqual({
      name: 'web',
      address: 'multiapp.example.test',
      platformAddress: 'multiapp.example.test',
    });
    // Non-primary web service → свой домен важнее выводимого, но выводимое имя
    // приезжает рядом отдельным полем (ROADMAP §9.3).
    expect(body.data.services).toContainEqual({
      name: 'admin',
      address: 'admin.example.com',
      platformAddress: 'admin.multiapp.example.test',
    });
    // Worker never gets an entry — it has no HTTP address at all.
    expect(body.data.services.some((s) => s.name === 'bot')).toBe(false);
  });

  it('не-primary web-сервис без своего домена получает выводимый поддомен (§9.3)', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db, 'nodom');
    setSetting(db, 'platform_domain', 'example.test');

    insertService(db, projectId, serverId, {
      name: 'web',
      role: 'web',
      serviceName: 'fd-nodom-web',
    });
    insertService(db, projectId, serverId, {
      name: 'admin',
      role: 'web',
      serviceName: 'fd-nodom-admin',
    });

    const app = makeApp(db);
    const res = await app.request(`/api/projects/${projectId}/addresses`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        all: string[];
        services: Array<{ name: string; address: string | null }>;
      };
    };

    // Раньше здесь был `address: null` — «сервис есть, адреса нет», хотя он
    // деплоился и слушал порт.
    expect(body.data.services).toContainEqual({
      name: 'admin',
      address: 'admin.nodom.example.test',
      platformAddress: 'admin.nodom.example.test',
    });
    // И то же имя видно в общем списке адресов проекта: по нему считается
    // трафик и проверяется сертификат.
    expect(body.data.all).toContain('admin.nodom.example.test');
  });

  it('без домена платформы выводить нечего — адрес остаётся null (§9.3)', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db, 'bare');

    insertService(db, projectId, serverId, {
      name: 'web',
      role: 'web',
      serviceName: 'fd-bare-web',
    });
    insertService(db, projectId, serverId, {
      name: 'admin',
      role: 'web',
      serviceName: 'fd-bare-admin',
    });

    const app = makeApp(db);
    const res = await app.request(`/api/projects/${projectId}/addresses`);
    const body = (await res.json()) as {
      data: { services: Array<{ name: string; address: string | null }> };
    };

    expect(body.data.services).toContainEqual({
      name: 'admin',
      address: null,
      platformAddress: null,
    });
  });

  it('returns 404 for a missing project without ever touching `services`', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const res = await app.request('/api/projects/does-not-exist/addresses');
    expect(res.status).toBe(404);
  });
});

/**
 * PLT-F22 и его сосед. Домен платформы принадлежит серверу, а инструкция про
 * DNS обязана называть IP ТОГО ЖЕ сервера: `getServerIp()` спрашивает
 * `ifconfig.me` с хоста панели и всегда отвечает адресом панели. Пока зона
 * была одна, ошибка была невидима; с доменом на сервер это стало инструкцией
 * «направьте запись на чужую машину».
 */
describe('GET /api/projects/:id/addresses — домен и IP берутся у сервера проекта', () => {
  function seedRemote(db: DbClient, opts: { domain?: string | null; publicIp?: string | null }) {
    db.insert(servers)
      .values({
        id: 'srv-remote',
        name: 'stand-157',
        host: '157.228.135.39',
        isLocal: false,
        publicIp: opts.publicIp ?? null,
        platformDomain: opts.domain ?? null,
      })
      .run();
    return db
      .insert(projects)
      .values({
        name: 'shop',
        serverId: 'srv-remote',
        repoUrl: 'https://github.com/acme/shop',
        kind: 'static',
        baseDir: '/srv/frostdeploy/shop',
        serviceName: 'fd-shop',
      })
      .returning({ id: projects.id })
      .get().id;
  }

  it('адрес выводится из домена своего сервера, а не из общей настройки', async () => {
    const db = makeDb();
    setSetting(db, 'platform_domain', 'sfotk-ai.ru');
    const projectId = seedRemote(db, { domain: 'freim.work', publicIp: '157.228.135.39' });

    const res = await makeApp(db).request(`/api/projects/${projectId}/addresses`);
    const body = (await res.json()) as { data: { platform: string; serverIp: string } };

    expect(body.data.platform).toBe('shop.freim.work');
    // И IP — сервера проекта, иначе владелец направит запись не туда.
    expect(body.data.serverIp).toBe('157.228.135.39');
  });

  it('сервер без своего домена берёт общую настройку — прежнее поведение', async () => {
    const db = makeDb();
    setSetting(db, 'platform_domain', 'sfotk-ai.ru');
    const projectId = seedRemote(db, { domain: null, publicIp: '157.228.135.39' });

    const res = await makeApp(db).request(`/api/projects/${projectId}/addresses`);
    const body = (await res.json()) as { data: { platform: string } };
    expect(body.data.platform).toBe('shop.sfotk-ai.ru');
  });

  it('у неизвестного IP удалённого сервера ответ пустой, а не адрес панели', async () => {
    // Лучше «не знаем», чем уверенный неверный адрес: по нему владелец
    // направит DNS и будет искать причину в другом месте.
    const db = makeDb();
    setSetting(db, 'platform_domain', 'sfotk-ai.ru');
    const projectId = seedRemote(db, { domain: 'freim.work', publicIp: null });

    const res = await makeApp(db).request(`/api/projects/${projectId}/addresses`);
    const body = (await res.json()) as { data: { serverIp: string } };
    expect(body.data.serverIp).toBe('');
  });
});
