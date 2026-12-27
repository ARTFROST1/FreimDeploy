/**
 * PATCH /api/projects/:id/domain/redirect — умолчание кода редиректа (QA F-43).
 *
 * Умолчание было 308 «постоянный», и это делало настройку доменов необратимой
 * на глазах у владельца: панель применяет смену мгновенно, но браузер, один раз
 * увидевший постоянный редирект, кэширует его и дальше ходит по запомненному
 * пути, не спрашивая сервер. Со стороны выглядит как «панель не применяет
 * настройку», и опровергнуть это изнутри панели нечем.
 *
 * Здесь проверяется, что умолчание одно и то же в трёх местах, где оно раньше
 * жило по отдельности: свежая строка домена, запрос без поля `redirectStatus`
 * и конфиг Caddy, который из этой строки рендерится.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, projects, domains } from '@fd/db';
import type { DbClient } from '@fd/db';
import { DEFAULT_REDIRECT_STATUS, isPermanentRedirect } from '@fd/shared';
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

const { createProjectsRouter } = await import('../projects.js');
const { customDomainRows } = await import('../../services/caddy-service.js');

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
  db.insert(projects)
    .values({
      id: 'p1',
      name: 'shop',
      serverId: 'local',
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      baseDir: '/srv/frostdeploy/shop',
      serviceName: 'fd-shop',
      status: 'active',
    })
    .run();
  return db;
}

function statusOf(db: DbClient, domain: string): number {
  return db.select().from(domains).where(eq(domains.domain, domain)).get()!.redirectStatus;
}

describe('PATCH /:id/domain/redirect — умолчание 307 (F-43)', () => {
  let db: DbClient;
  let app: Hono<{ Variables: { db: DbClient } }>;

  beforeEach(async () => {
    db = makeDb();
    setSetting(db, 'platform_domain', 'sfotk-ai.ru');
    app = makeApp(db);
    for (const domain of ['sfotk-ai.online', 'www.sfotk-ai.online']) {
      const res = await app.request('/api/projects/p1/domain', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain }),
      });
      expect(res.status).toBe(200);
    }
  });

  function setRedirect(body: Record<string, unknown>) {
    return app.request('/api/projects/p1/domain/redirect', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('свежепривязанный домен несёт временный код, а не постоянный', () => {
    // Именно это значение панель подставляет в момент, когда домен впервые
    // превращают в редирект — пустого поля там не бывает.
    expect(statusOf(db, 'sfotk-ai.online')).toBe(DEFAULT_REDIRECT_STATUS);
    expect(isPermanentRedirect(statusOf(db, 'sfotk-ai.online'))).toBe(false);
  });

  it('запрос без redirectStatus принимается и даёт 307', async () => {
    const res = await setRedirect({
      domain: 'www.sfotk-ai.online',
      redirectTo: 'sfotk-ai.online',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { redirectStatus: number } };
    expect(body.data.redirectStatus).toBe(DEFAULT_REDIRECT_STATUS);
    expect(statusOf(db, 'www.sfotk-ai.online')).toBe(DEFAULT_REDIRECT_STATUS);
  });

  it('постоянный код остаётся доступным — это осознанный выбор, а не запрет', async () => {
    const res = await setRedirect({
      domain: 'www.sfotk-ai.online',
      redirectTo: 'sfotk-ai.online',
      redirectStatus: 308,
    });
    expect(res.status).toBe(200);
    expect(statusOf(db, 'www.sfotk-ai.online')).toBe(308);
  });

  it('снятие редиректа не возвращает домен к постоянному коду', async () => {
    await setRedirect({
      domain: 'www.sfotk-ai.online',
      redirectTo: 'sfotk-ai.online',
      redirectStatus: 308,
    });
    const res = await setRedirect({ domain: 'www.sfotk-ai.online', redirectTo: null });
    expect(res.status).toBe(200);
    expect(statusOf(db, 'www.sfotk-ai.online')).toBe(DEFAULT_REDIRECT_STATUS);
  });

  it('чужой код отвергается — список допустимых один на всю систему', async () => {
    const res = await setRedirect({
      domain: 'www.sfotk-ai.online',
      redirectTo: 'sfotk-ai.online',
      redirectStatus: 303,
    });
    expect(res.status).toBe(400);
    expect(statusOf(db, 'www.sfotk-ai.online')).toBe(DEFAULT_REDIRECT_STATUS);
  });

  it('то же умолчание доходит до рендера конфига', async () => {
    await setRedirect({ domain: 'www.sfotk-ai.online', redirectTo: 'sfotk-ai.online' });
    const rows = customDomainRows(db, { id: 'p1', domain: null });
    const www = rows.find((row) => row.domain === 'www.sfotk-ai.online');
    expect(www).toEqual({
      domain: 'www.sfotk-ai.online',
      redirectTo: 'sfotk-ai.online',
      redirectStatus: DEFAULT_REDIRECT_STATUS,
    });
  });
});
