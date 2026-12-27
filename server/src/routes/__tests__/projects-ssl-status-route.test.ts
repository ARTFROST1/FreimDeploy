/**
 * GET /api/projects/:id/ssl-status — ответ проекту БЕЗ кастомного домена
 * (ROADMAP §3.43, найдено на E-1).
 *
 * Роут отдавал `400 «Project has no domain»`, если у проекта только
 * платформенный адрес, — при том что сертификат у этого адреса есть и
 * `GET /:id/certificates` его показывает. 400 в ответ на «какой у меня TLS»
 * читается как поломка панели, а не как «этот роут про другое».
 *
 * Теперь роут отвечает про АДРЕС, а не про строку `projects.domain`: свой
 * домен, если он есть, иначе выводимый платформенный адрес. 400 остаётся
 * ровно для случая, когда у проекта нет ни одного адреса вообще (домена
 * платформы нет / это голый IP, своих доменов не привязано).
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

const checkSslStatusMock = vi.fn(async () => ({ sslStatus: 'active' as const }));

vi.mock('../../services/proxy-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../services/proxy-service.js')>(
    '../../services/proxy-service.js',
  );
  return {
    ...actual,
    getServerIp: vi.fn(async () => '203.0.113.10'),
    checkSslStatus: (...args: unknown[]) => checkSslStatusMock(...(args as [])),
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
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/projects', createProjectsRouter(fakeRuntime()));
  return app;
}

function makeDb(platformDomain: string | null = 'obrazz-ai.ru'): DbClient {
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
      kind: 'static',
      serviceName: 'fd-shop',
      serverId: 'local',
      repoUrl: 'https://github.com/o/r.git',
      baseDir: '/srv/frostdeploy/shop',
    })
    .run();
  if (platformDomain) setSetting(db, 'platform_domain', platformDomain);
  return db;
}

describe('GET /:id/ssl-status — проект без кастомного домена (§3.43)', () => {
  beforeEach(() => {
    checkSslStatusMock.mockClear();
    checkSslStatusMock.mockResolvedValue({ sslStatus: 'active' as const });
  });

  it('отвечает про платформенный адрес, а не 400', async () => {
    const db = makeDb();
    const res = await makeApp(db).request('/api/projects/p1/ssl-status');

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { sslStatus: string; domain: string; scope: string };
    };
    expect(body.data.domain).toBe('shop.obrazz-ai.ru');
    expect(body.data.scope).toBe('platform');
    expect(body.data.sslStatus).toBe('active');
    expect(checkSslStatusMock).toHaveBeenCalledWith(expect.anything(), 'shop.obrazz-ai.ru');
  });

  it('платформенный адрес не ждёт verifiedAt — строки домена у него нет вовсе', async () => {
    const db = makeDb();
    const res = await makeApp(db).request('/api/projects/p1/ssl-status');
    expect(res.status).toBe(200);
    // Не «pending» из-за отсутствующей строки в `domains`: проверка реально
    // выполнена.
    expect(checkSslStatusMock).toHaveBeenCalledOnce();
  });

  it('свой домен приоритетнее платформенного адреса', async () => {
    const db = makeDb();
    db.insert(domains)
      .values({
        projectId: 'p1',
        domain: 'shop.example.com',
        isPrimary: true,
        sslStatus: 'pending',
      })
      .run();
    db.update(projects).set({ domain: 'shop.example.com' }).run();

    const res = await makeApp(db).request('/api/projects/p1/ssl-status');
    const body = (await res.json()) as { data: { domain: string; scope: string } };
    expect(body.data.domain).toBe('shop.example.com');
    expect(body.data.scope).toBe('custom');
  });

  it('свой домен без verifiedAt по-прежнему pending, без обращения к Caddy', async () => {
    const db = makeDb();
    db.insert(domains)
      .values({
        projectId: 'p1',
        domain: 'shop.example.com',
        isPrimary: true,
        sslStatus: 'pending',
      })
      .run();
    db.update(projects).set({ domain: 'shop.example.com' }).run();

    const res = await makeApp(db).request('/api/projects/p1/ssl-status');
    const body = (await res.json()) as { data: { sslStatus: string } };
    expect(body.data.sslStatus).toBe('pending');
    expect(checkSslStatusMock).not.toHaveBeenCalled();
  });

  it('400 остаётся ровно для проекта без единого адреса', async () => {
    const db = makeDb(null); // домена платформы нет — выводить нечего
    const res = await makeApp(db).request('/api/projects/p1/ssl-status');
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/адрес/i);
  });
});
