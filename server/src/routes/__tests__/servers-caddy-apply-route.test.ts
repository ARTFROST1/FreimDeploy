/**
 * POST /api/servers/:id/caddy-apply — ручной перекат конфига Caddy
 * (ROADMAP §8.0).
 *
 * Конфиг Caddy — чистая функция базы, и применяется он целиком (инвариант 1
 * карты caddy-domains.md). Но у владельца не было НИ ОДНОЙ кнопки, которая
 * просто применяет его: `servers.ts` умел только `check` и `scan`. Сервер,
 * которому apply не доехал (SSH моргнул при смене домена платформы, при
 * привязке домена, при удалении проекта), догонялся единственным способом —
 * пересохранить домен ещё раз или задеплоить на нём какой-нибудь проект. То
 * есть починка требовала изменить что-то ДРУГОЕ, а отчёт панели при этом прямо
 * называл сервер, которому не доехало.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects, services } from '@fd/db';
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

const { applyServerCaddyConfig } = await import('../../services/caddy-service.js');
const serversRoutes = (await import('../servers.js')).default;

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/servers', serversRoutes);
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  setSetting(db, 'platform_domain', 'obrazz-ai.ru');
  return db;
}

function seedServer(db: DbClient, id: string, profile: 'owner' | 'guest' = 'owner') {
  db.insert(servers).values({ id, name: id, host: '203.0.113.10', isLocal: false, profile }).run();
}

function seedSite(db: DbClient, serverId: string, name: string) {
  db.insert(projects)
    .values({
      id: name,
      name,
      serverId,
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      baseDir: `/srv/frostdeploy/${name}`,
      serviceName: `fd-${name}`,
      status: 'active',
    })
    .run();
  db.insert(services)
    .values({
      projectId: name,
      serverId,
      name: 'web',
      runtime: 'static',
      role: 'web',
      serviceName: `fd-${name}-web`,
      status: 'active',
    })
    .run();
}

describe('POST /:id/caddy-apply — ручной перекат конфига (§8.0)', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    vi.mocked(applyServerCaddyConfig).mockClear();
    vi.mocked(applyServerCaddyConfig).mockResolvedValue(undefined);
  });

  it('применяет конфиг и говорит, сколько имён обслуживает сервер', async () => {
    seedServer(db, 'srv1');
    seedSite(db, 'srv1', 'shop');

    const res = await makeApp(db).request('/api/servers/srv1/caddy-apply', { method: 'POST' });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { applied: boolean; sites: number } };
    expect(body.data.applied).toBe(true);
    expect(body.data.sites).toBe(1);
    // Только id: первым аргументом идёт клиент drizzle, и сравнивать его целиком
    // значит заставить vitest сериализовать всю схему в дифф.
    expect(vi.mocked(applyServerCaddyConfig).mock.calls.map((call) => call[1])).toEqual(['srv1']);
  });

  it('несуществующий сервер — 404, apply не зовётся', async () => {
    const res = await makeApp(db).request('/api/servers/nope/caddy-apply', { method: 'POST' });

    expect(res.status).toBe(404);
    expect(applyServerCaddyConfig).not.toHaveBeenCalled();
  });

  it('guest-сервер: чужой Caddy не трогаем, и об этом сказано прямо', async () => {
    // Инвариант 8: его веб-сервер ставили не мы. applyServerCaddyConfig и сам
    // вышел бы рано, но кнопка, молча рапортующая «применено», врала бы.
    seedServer(db, 'guest1', 'guest');

    const res = await makeApp(db).request('/api/servers/guest1/caddy-apply', { method: 'POST' });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { applied: boolean; reason: string } };
    expect(body.data.applied).toBe(false);
    expect(body.data.reason).toBe('guest');
    expect(applyServerCaddyConfig).not.toHaveBeenCalled();
  });

  it('сбой применения доносит причину, а не «что-то пошло не так»', async () => {
    // Caddy отвергает конфиг ЦЕЛИКОМ из-за одного нечитаемого лог-файла и
    // продолжает работать на предыдущем (инвариант 5) — текст отказа здесь
    // единственное, по чему это диагностируется.
    seedServer(db, 'srv1');
    vi.mocked(applyServerCaddyConfig).mockRejectedValue(
      new Error('Caddy config load failed on srv1: HTTP 400 loading logger'),
    );

    const res = await makeApp(db).request('/api/servers/srv1/caddy-apply', { method: 'POST' });

    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('CADDY_ERROR');
    expect(body.error.message).toContain('HTTP 400 loading logger');
  });
});
