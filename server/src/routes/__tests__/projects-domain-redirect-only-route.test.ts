/**
 * PATCH /api/projects/:id/domain/redirect — redirect-only домен (ROADMAP §3.4,
 * `docs/DOMAINS.md` «Next steps» п. 1).
 *
 * Раньше редирект можно было настроить ТОЛЬКО на уже привязанном домене:
 * владелец, который держит `old-brand.ru` исключительно ради перенаправления
 * на живой адрес проекта, обязан был сперва прикрепить его полноценным
 * адресом — то есть на несколько секунд включить обслуживание сайта на имени,
 * которое он обслуживать не собирался, и (если это был ПЕРВЫЙ его домен)
 * получить его же в `projects.domain` как «основной домен проекта».
 *
 * Теперь PATCH создаёт строку сам. Две границы, обе проверяются здесь:
 *   - имя источника проходит через РЕЕСТР адресов (`addressOwner`) — иначе
 *     этот путь стал бы вторым, не спрашивающим реестр, входом в таблицу
 *     `domains` (карта caddy-domains.md, карта последствий);
 *   - цель по-прежнему обязана быть адресом ЭТОГО проекта — иначе панель
 *     превращается в открытый редиректор на чужой проект.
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
import { DEFAULT_REDIRECT_STATUS } from '@fd/shared';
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
const { applyServerCaddyConfig, customDomainRows, projectAddresses } =
  await import('../../services/caddy-service.js');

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

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  seedProject(db, 'p1', 'shop');
  setSetting(db, 'platform_domain', 'sfotk-ai.ru');
  return db;
}

function row(db: DbClient, domain: string) {
  return db.select().from(domains).where(eq(domains.domain, domain)).get();
}

describe('PATCH /:id/domain/redirect — redirect-only домен (§3.4)', () => {
  let db: DbClient;
  let app: Hono<{ Variables: { db: DbClient } }>;

  beforeEach(() => {
    db = makeDb();
    app = makeApp(db);
    vi.mocked(applyServerCaddyConfig).mockClear();
  });

  function setRedirect(body: Record<string, unknown>) {
    return app.request('/api/projects/p1/domain/redirect', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('создаёт непривязанный домен как редирект на платформенный адрес проекта', async () => {
    const res = await setRedirect({
      domain: 'old-brand.ru',
      redirectTo: 'shop.sfotk-ai.ru',
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { created: boolean; redirectStatus: number } };
    expect(body.data.created).toBe(true);
    expect(body.data.redirectStatus).toBe(DEFAULT_REDIRECT_STATUS);

    const created = row(db, 'old-brand.ru');
    expect(created?.projectId).toBe('p1');
    expect(created?.redirectTo).toBe('shop.sfotk-ai.ru');
  });

  it('redirect-only домен НЕ становится основным доменом проекта', async () => {
    await setRedirect({ domain: 'old-brand.ru', redirectTo: 'shop.sfotk-ai.ru' });

    // `projects.domain` — зеркало ПЕРВОГО обслуживающего домена, и половина
    // панели читает именно его. Имя, заведённое только ради перенаправления,
    // им быть не должно, даже когда оно единственная строка в `domains`.
    expect(db.select().from(projects).where(eq(projects.id, 'p1')).get()?.domain).toBeNull();
    expect(row(db, 'old-brand.ru')?.isPrimary).toBe(false);
  });

  it('созданная строка сразу едет в конфиг Caddy редиректом', async () => {
    await setRedirect({ domain: 'old-brand.ru', redirectTo: 'shop.sfotk-ai.ru' });

    expect(applyServerCaddyConfig).toHaveBeenCalledTimes(1);
    expect(customDomainRows(db, { id: 'p1', domain: null })).toContainEqual({
      domain: 'old-brand.ru',
      redirectTo: 'shop.sfotk-ai.ru',
      redirectStatus: DEFAULT_REDIRECT_STATUS,
    });
    expect(projectAddresses(db, { id: 'p1', name: 'shop', domain: null })).toContain(
      'old-brand.ru',
    );
  });

  it('цель обязана быть адресом ЭТОГО проекта — строка не создаётся', async () => {
    seedProject(db, 'p2', 'other');
    const res = await setRedirect({ domain: 'old-brand.ru', redirectTo: 'other.sfotk-ai.ru' });

    expect(res.status).toBe(400);
    expect(row(db, 'old-brand.ru')).toBeUndefined();
    expect(applyServerCaddyConfig).not.toHaveBeenCalled();
  });

  it('имя, занятое другим проектом, отвергается реестром адресов (409)', async () => {
    seedProject(db, 'p2', 'other');
    db.insert(domains)
      .values({ projectId: 'p2', domain: 'taken.ru', isPrimary: true, sslStatus: 'pending' })
      .run();

    const res = await setRedirect({ domain: 'taken.ru', redirectTo: 'shop.sfotk-ai.ru' });

    expect(res.status).toBe(409);
    // Домен остался у прежнего владельца — реестр не переписывает чужие строки.
    expect(row(db, 'taken.ru')?.projectId).toBe('p2');
  });

  it('имя из пространства имён платформы отвергается (409)', async () => {
    const res = await setRedirect({ domain: 'random.sfotk-ai.ru', redirectTo: 'shop.sfotk-ai.ru' });

    expect(res.status).toBe(409);
    expect(row(db, 'random.sfotk-ai.ru')).toBeUndefined();
  });

  it('мусор вместо имени хоста отвергается (400), строка не создаётся', async () => {
    const res = await setRedirect({ domain: 'не домен', redirectTo: 'shop.sfotk-ai.ru' });

    expect(res.status).toBe(400);
    expect(row(db, 'не домен')).toBeUndefined();
  });

  it('снятие редиректа у непривязанного домена по-прежнему 404 — снимать нечего', async () => {
    const res = await setRedirect({ domain: 'never-seen.ru', redirectTo: null });

    expect(res.status).toBe(404);
    expect(row(db, 'never-seen.ru')).toBeUndefined();
  });

  it('отвязка цели не оставляет висячий редирект', async () => {
    // Цель — свой домен, а не платформенный адрес: платформенный отвязать нельзя.
    await app.request('/api/projects/p1/domain', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'new-brand.ru' }),
    });
    await setRedirect({ domain: 'old-brand.ru', redirectTo: 'new-brand.ru' });
    expect(row(db, 'old-brand.ru')?.redirectTo).toBe('new-brand.ru');

    const res = await app.request('/api/projects/p1/domain?domain=new-brand.ru', {
      method: 'DELETE',
    });
    expect(res.status).toBe(200);

    // Редирект снят той же чисткой, что и для обычного домена: строка живёт
    // дальше и снова обслуживает сайт, а не указывает в никуда.
    expect(row(db, 'old-brand.ru')?.redirectTo).toBeNull();
  });
});
