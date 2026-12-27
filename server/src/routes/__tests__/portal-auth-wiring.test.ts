import { describe, it, expect, beforeEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects } from '@fd/db';
import type { DbClient } from '@fd/db';
import { hashApiKey } from '../../lib/crypto.js';

/**
 * Проводка `/api/portal/*` — целиком, с НАСТОЯЩИМ `portalAuthMiddleware`.
 *
 * Почему отдельный файл (живой прогон CMS 2026-08-30, находка CMS-F6):
 * два существующих теста обходят ровно то место, где продукт сломался.
 * `middleware/__tests__/portal-auth.test.ts` вешает guard как
 * `app.use('/projects/:id/*')`, а продакшн — как `app.use('*')`; в Hono
 * middleware с wildcard-паттерном НЕ видит параметров маршрута, поэтому
 * `c.req.param('id')` там `undefined`. `routes/__tests__/portal-redeploy-route.test.ts`
 * middleware вовсе замокан. В итоге весь `/api/portal/*` отвечал 401 на любой
 * запрос — публикация из CMS-портала коммитила в GitHub и никогда не запускала
 * пересборку, — а оба теста оставались зелёными.
 *
 * Отсюда правило этого файла: никаких моков middleware и никакой своей
 * проводки. Роутер собирается тем же `createPortalRouter`, что и в бою.
 */

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const { createPortalRouter } = await import('../portal.js');

const VALID_KEY = 'portal-key-valid';

function fakeRuntime() {
  return {
    bus: { subscribe: () => () => {}, emit: () => {} },
    controller: { wake: () => {} },
  } as never;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  db.insert(projects)
    .values({
      id: 'proj-1',
      serverId: 'local',
      name: 'demo',
      repoUrl: 'https://github.com/acme/demo',
      branch: 'main',
      framework: 'static',
      kind: 'static',
      baseDir: '/srv/frostdeploy/demo',
      serviceName: 'demo',
      portalApiKeyHash: hashApiKey(VALID_KEY),
    })
    .run();
  return db;
}

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.route('/api/portal', createPortalRouter(fakeRuntime()));
  return app;
}

describe('/api/portal/* — авторизация в боевой проводке роутера', () => {
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    app = makeApp(makeDb());
  });

  it('пропускает верный ключ проекта (регрессия: guard не видел id и бил 401 всегда)', async () => {
    const res = await app.request('/api/portal/projects/proj-1/status', {
      headers: { authorization: `Bearer ${VALID_KEY}` },
    });

    expect(res.status).toBe(200);
  });

  it('отбивает неверный ключ', async () => {
    const res = await app.request('/api/portal/projects/proj-1/status', {
      headers: { authorization: 'Bearer nope' },
    });

    expect(res.status).toBe(401);
  });

  it('отбивает запрос без заголовка авторизации', async () => {
    const res = await app.request('/api/portal/projects/proj-1/status');

    expect(res.status).toBe(401);
  });

  it('не даёт ключом одного проекта ходить в другой', async () => {
    const res = await app.request('/api/portal/projects/proj-does-not-exist/status', {
      headers: { authorization: `Bearer ${VALID_KEY}` },
    });

    expect(res.status).toBe(401);
  });

  it('остаётся fail-closed на пути, которого в роутере нет', async () => {
    const res = await app.request('/api/portal/whatever', {
      headers: { authorization: `Bearer ${VALID_KEY}` },
    });

    expect(res.status).not.toBe(200);
  });
});
