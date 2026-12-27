/**
 * PUT /api/projects/:id/domain — отказ по реестру занятых адресов (QA F-37).
 *
 * Проверялась только уникальность в таблице `domains`, поэтому проходило всё,
 * что выводится: адрес панели, адрес портала, платформенный адрес другого
 * проекта, любое имя под доменом платформы. Худший случай — адрес панели:
 * маршрут панели уступал проекту, и вместе с маршрутом исчезала проверка
 * клиентского сертификата.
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

// Ни Caddy, ни внешней сети в этом тесте нет: проверяется решение «пускать или
// нет», которое принимается ДО обоих.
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

async function attach(app: Hono<{ Variables: { db: DbClient } }>, id: string, domain: string) {
  return app.request(`/api/projects/${id}/domain`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ domain }),
  });
}

describe('PUT /:id/domain — реестр занятых адресов', () => {
  let db: DbClient;
  let app: Hono<{ Variables: { db: DbClient } }>;

  beforeEach(() => {
    db = makeDb();
    setSetting(db, 'platform_domain', 'sfotk-ai.ru');
    setSetting(db, 'admin_domain', 'frostdeploy.sfotk-ai.ru');
    seedProject(db, 'p1', 'shop');
    seedProject(db, 'p2', 'blog');
    app = makeApp(db);
  });

  it('адрес панели отклоняется и объясняет почему', async () => {
    const res = await attach(app, 'p1', 'frostdeploy.sfotk-ai.ru');
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/панел/i);
    // …и ничего не записано.
    expect(db.select().from(domains).all()).toHaveLength(0);
  });

  it('адрес портала отклоняется', async () => {
    const res = await attach(app, 'p1', 'cms.sfotk-ai.ru');
    expect(res.status).toBe(409);
    expect(db.select().from(domains).all()).toHaveLength(0);
  });

  it('платформенный адрес другого проекта отклоняется и называет его', async () => {
    const res = await attach(app, 'p1', 'blog.sfotk-ai.ru');
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/«blog»/);
  });

  it('любое свободное имя под доменом платформы отклоняется — это адресное пространство платформы', async () => {
    // Ровно этот случай прошёл на живом сервере.
    const res = await attach(app, 'p1', 'random.sfotk-ai.ru');
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/адресное пространство платформы/i);
  });

  it('чужой домен привязывается', async () => {
    const res = await attach(app, 'p1', 'sfotk-ai.online');
    expect(res.status).toBe(200);
    expect(db.select().from(domains).all()).toHaveLength(1);
  });

  it('домен, уже привязанный к другому проекту, отклоняется', async () => {
    expect((await attach(app, 'p1', 'sfotk-ai.online')).status).toBe(200);
    const res = await attach(app, 'p2', 'sfotk-ai.online');
    expect(res.status).toBe(409);
  });

  it('www к своему домену привязывается — это явный редирект (F-40)', async () => {
    expect((await attach(app, 'p1', 'sfotk-ai.online')).status).toBe(200);
    expect((await attach(app, 'p1', 'www.sfotk-ai.online')).status).toBe(200);
  });
});
