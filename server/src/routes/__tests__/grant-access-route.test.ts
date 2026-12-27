import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects } from '@fd/db';
import type { DbClient } from '@fd/db';
import { setSetting } from '../../services/settings-service.js';
import { setPortalApiKey, verifyPortalApiKeyForProject } from '../../services/project-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

// Task 6: one-click client provisioning from the project card. Only the two
// cms-service entry points that actually reach the network/portal are mocked
// — setPortalApiKey, getProject, parseGitHubUrl, platformAddress all run for
// real against the in-memory db, the same way cms-routes.test.ts keeps
// portalDomainSite real rather than doubling it.
const portalAdminFetch = vi.hoisted(() => vi.fn());
const getCmsStatus = vi.hoisted(() => vi.fn());
// CMS-F3: grant/revoke переключают frame-ancestors сайта — маршруты обязаны
// сами перекатывать Caddy-конфиг, не дожидаясь следующего деплоя. Мокается,
// чтобы тесты не тянулись к живому caddy-сокету.
const applyServerCaddyConfig = vi.hoisted(() => vi.fn());

vi.mock('../../services/cms-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/cms-service.js')>();
  return { ...actual, portalAdminFetch, getCmsStatus };
});
vi.mock('../../services/caddy-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/caddy-service.js')>();
  return { ...actual, applyServerCaddyConfig };
});
/**
 * CMS-F31: маршрут теперь ПРОВЕРЯЕТ токен в GitHub до создания клиента.
 * Настоящий вызов в тестах недопустим (сеть в CI, и `acme/shop` не существует
 * — живой GitHub ответил бы 404 и уронил бы соседние тесты, которые про Caddy,
 * а не про токен). Умолчание — «токен читает репозиторий»; тесты про сам
 * контроль переопределяют его явно.
 */
const repoReadableWith = vi.hoisted(() => vi.fn());
vi.mock('../../services/git-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/git-service.js')>();
  return { ...actual, repoReadableWith };
});

const { createProjectsRouter } = await import('../projects.js');

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

type Env = { Variables: { db: DbClient } };

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

/** Enough of WorkerRuntime for this route: nothing is enqueued here. */
function fakeRuntime() {
  return {
    bus: { subscribe: () => () => {}, emit: () => {} },
    controller: { wake: () => {} },
  } as never;
}

function makeApp(db: DbClient) {
  const app = new Hono<Env>();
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

function seedProject(db: DbClient, overrides: Partial<typeof projects.$inferInsert> = {}) {
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  db.insert(projects)
    .values({
      id: 'p1',
      name: 'shop',
      serverId: 'local',
      repoUrl: 'https://github.com/acme/shop',
      branch: 'main',
      kind: 'static',
      baseDir: '/srv/frostdeploy/shop',
      serviceName: 'fd-shop',
      status: 'active',
      ...overrides,
    })
    .run();
}

describe('POST /api/projects/:id/grant-access', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    portalAdminFetch.mockReset();
    getCmsStatus.mockReset();
    applyServerCaddyConfig.mockReset();
    applyServerCaddyConfig.mockResolvedValue(undefined);
    repoReadableWith.mockReset();
    repoReadableWith.mockResolvedValue({ ok: true });
  });

  // CMS-F3: успешная выдача обязана перекатить Caddy (frame-ancestors для
  // iframe редактора появляется сразу, а не при следующем деплое).
  it('re-applies the Caddy config after a successful grant', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');
    portalAdminFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { id: 'c1' } }), { status: 201 }),
      );
    getCmsStatus.mockResolvedValue({ enabled: true, active: true, url: 'https://cms.example.com' });

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client@example.com', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(200);
    expect(applyServerCaddyConfig).toHaveBeenCalledWith(db, 'local', expect.anything());
  });

  it('a failed Caddy re-apply does not fail the grant (client already provisioned)', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');
    portalAdminFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { id: 'c1' } }), { status: 201 }),
      );
    getCmsStatus.mockResolvedValue({ enabled: true, active: true, url: 'https://cms.example.com' });
    applyServerCaddyConfig.mockRejectedValue(new Error('caddy down'));

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client@example.com', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(200);
  });

  it('issues a portal key, generates a password, and provisions the client via the portal admin API', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');
    portalAdminFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { id: 'c1' } }), { status: 201 }),
      );
    getCmsStatus.mockResolvedValue({
      enabled: true,
      active: true,
      url: 'https://cms.example.com',
    });

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client@example.com', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.email).toBe('client@example.com');
    expect(typeof body.data.password).toBe('string');
    expect(body.data.password.length).toBeGreaterThanOrEqual(10);
    expect(body.data.portalUrl).toBe('https://cms.example.com');

    expect(portalAdminFetch).toHaveBeenCalledTimes(2);
    const [calledDb, path, init] = portalAdminFetch.mock.calls[1]!;
    expect(calledDb).toBe(db);
    expect(path).toBe('/admin/clients');
    expect(init.method).toBe('POST');
    const sentBody = JSON.parse(init.body as string);
    expect(sentBody).toMatchObject({
      email: 'client@example.com',
      password: body.data.password,
      githubPat: 'ghp_abc123',
      repoOwner: 'acme',
      repoName: 'shop',
      branch: 'main',
      siteUrl: 'https://shop.example.com',
      frostdeployBaseUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
    });
    expect(typeof sentBody.frostdeployApiKey).toBe('string');
    expect(sentBody.frostdeployApiKey.length).toBeGreaterThan(10);
    expect(sentBody.frostdeployProjectId).toBe('p1');
  });

  // CMS-F1 (Les-Mubles, 2026-08-17): монорепо-проект держит сайт в подкаталоге
  // (services.root_dir web-сервиса). Без contentRoot портал искал
  // content.schema.json в корне репо → 404 на первом экране редактора.
  it('передаёт порталу contentRoot из rootDir web-сервиса проекта', async () => {
    seedProject(db);
    db.insert(schema.services)
      .values({
        id: 's1',
        projectId: 'p1',
        serverId: 'local',
        name: 'app',
        runtime: 'node',
        role: 'web',
        rootDir: 'website',
        serviceName: 'fd-shop',
      })
      .run();
    db.insert(schema.services)
      .values({
        id: 's2',
        projectId: 'p1',
        serverId: 'local',
        name: 'telegram-bot',
        runtime: 'python',
        role: 'worker',
        rootDir: 'bots/telegram',
        serviceName: 'fd-shop-telegram-bot',
      })
      .run();
    setSetting(db, 'platform_domain', 'example.com');
    portalAdminFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { id: 'c1' } }), { status: 201 }),
      );
    getCmsStatus.mockResolvedValue({ enabled: true, active: true, url: 'https://cms.example.com' });

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client@example.com', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(200);
    const sentBody = JSON.parse(portalAdminFetch.mock.calls[1]![2].body as string);
    expect(sentBody.contentRoot).toBe('website');
  });

  // Сайт в корне репо (без services-строк и без legacy rootDir): contentRoot
  // не отправляется вовсе — старый портал такой ключ просто не знает.
  it('не передаёт contentRoot, когда у проекта нет rootDir', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');
    portalAdminFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { id: 'c1' } }), { status: 201 }),
      );
    getCmsStatus.mockResolvedValue({ enabled: true, active: true, url: 'https://cms.example.com' });

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client@example.com', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(200);
    const sentBody = JSON.parse(portalAdminFetch.mock.calls[1]![2].body as string);
    expect('contentRoot' in sentBody).toBe(false);
  });

  // F1 regression: setPortalApiKey used to be called (and rotate the stored
  // hash) BEFORE the portal call, so any failure after that point silently
  // broke an already-provisioned client's redeploy — the old key stopped
  // verifying and the new one was never delivered anywhere. The route must
  // only persist the new key once the portal has ack'd 201.
  it('leaves the existing portal key untouched when the portal call fails (no rotation on failure)', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');
    const oldKey = setPortalApiKey(db, 'p1');
    expect(oldKey).not.toBeNull();
    portalAdminFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: false,
            error: { code: 'CONFLICT', message: 'Email already registered' },
          }),
          { status: 409 },
        ),
      );

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client@example.com', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(409);
    expect(verifyPortalApiKeyForProject(db, 'p1', oldKey!)).toBe(true);
  });

  // F2 regression: a non-GitHub repoUrl made parseGitHubUrl throw unhandled,
  // surfacing as an opaque 500 instead of a clean client error.
  it('400s with BAD_REQUEST for a non-GitHub repoUrl', async () => {
    seedProject(db, { repoUrl: 'https://gitlab.com/x/y' });
    setSetting(db, 'platform_domain', 'example.com');

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client@example.com', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('BAD_REQUEST');
    expect(portalAdminFetch).not.toHaveBeenCalled();
  });

  it('404s when the project does not exist', async () => {
    const res = await makeApp(db).request('/api/projects/missing/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client@example.com', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('NOT_FOUND');
    expect(portalAdminFetch).not.toHaveBeenCalled();
  });

  it('400s when the project has no platform domain to derive a siteUrl from', async () => {
    seedProject(db);
    // No platform_domain setting at all.

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client@example.com', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.message).toMatch(/домен платформы/i);
    expect(portalAdminFetch).not.toHaveBeenCalled();
  });

  it('409s with CMS_NOT_ENABLED when the portal has never been enabled', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');
    portalAdminFetch.mockRejectedValue(new Error('CMS_NOT_ENABLED'));

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client@example.com', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('CMS_NOT_ENABLED');
    expect(body.error.message).toMatch(/включите CMS/i);
  });

  it('409s with CMS_UNAVAILABLE when the portal is enabled but stopped (soft-disable)', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');
    portalAdminFetch.mockRejectedValue(new Error('CMS_UNAVAILABLE'));

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client@example.com', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('CMS_UNAVAILABLE');
    expect(body.error.message).toMatch(/вкладку CMS/i);
  });

  it('409s with CLIENT_EXISTS when the project already has a portal client', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');
    portalAdminFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [
            {
              id: 'c1',
              email: 'old@x.ru',
              frostdeployProjectId: 'p1',
              siteUrl: 's',
              createdAt: 'now',
            },
          ],
        }),
        { status: 200 },
      ),
    );
    setPortalApiKey(db, 'p1', 'existing-key');

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'new@x.ru', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error.code).toBe('CLIENT_EXISTS');
    // Инвариант: существующий ключ НЕ ротирован
    expect(verifyPortalApiKeyForProject(db, 'p1', 'existing-key')).toBe(true);
  });

  // Review fix: if the guard can't confirm there's no existing client (portal
  // 500s, or replies with junk), it must fail closed rather than silently
  // falling through to provisioning — that would rotate an existing client's
  // key, which is the exact bug this guard exists to prevent.
  it('502s and does not provision when the client list is unavailable', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');
    const oldKey = setPortalApiKey(db, 'p1');
    expect(oldKey).not.toBeNull();
    portalAdminFetch.mockResolvedValueOnce(new Response('Internal', { status: 500 }));

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'new@x.ru', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(502);
    expect(portalAdminFetch).toHaveBeenCalledTimes(1);
    expect(verifyPortalApiKeyForProject(db, 'p1', oldKey!)).toBe(true);
  });

  it('502s on a malformed client list body', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');
    const oldKey = setPortalApiKey(db, 'p1');
    expect(oldKey).not.toBeNull();
    portalAdminFetch.mockResolvedValueOnce(new Response('not json', { status: 200 }));

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'new@x.ru', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(502);
    expect(portalAdminFetch).toHaveBeenCalledTimes(1);
    expect(verifyPortalApiKeyForProject(db, 'p1', oldKey!)).toBe(true);
  });

  it('forwards a 409 CONFLICT from the portal (duplicate email)', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');
    portalAdminFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: false,
            error: { code: 'CONFLICT', message: 'Email already registered' },
          }),
          { status: 409 },
        ),
      );

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client@example.com', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('CONFLICT');
    expect(body.error.message).toBe('Email already registered');
  });

  it('502s with the response text when the portal fails unexpectedly', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');
    portalAdminFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response('boom', { status: 500 }));

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client@example.com', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('PORTAL_ERROR');
    expect(body.error.message).toContain('boom');
  });

  // F3: a 409 whose body isn't (valid) JSON must still fall back to a clean
  // CONFLICT envelope rather than throwing while parsing the portal response.
  it('falls back to CONFLICT/"Email already registered" for a 409 with an unparseable body', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');
    portalAdminFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response('not json', { status: 409 }));

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client@example.com', githubPat: 'ghp_abc123' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('CONFLICT');
    expect(body.error.message).toBe('Email already registered');
  });

  it('400s on an invalid body (bad email / missing githubPat)', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');

    const res = await makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'not-an-email', githubPat: '' }),
    });

    expect(res.status).toBe(400);
    expect(portalAdminFetch).not.toHaveBeenCalled();
  });
});

// Final review I2: the project-card "Отозвать доступ" button used to only
// null the portal-key hash — the portal client row (login!) survived, so the
// client could still sign into the CMS editor. The route must now also
// delete the matching portal client, tolerating a disabled/unreachable
// portal by degrading to a `warning` rather than failing the request (same
// pattern as cms-routes.test.ts's DELETE /clients/:id suite).
describe('DELETE /api/projects/:id/portal-key', () => {
  let db: DbClient;

  function mockClientList(overrides: Partial<Record<string, unknown>> = {}) {
    return new Response(
      JSON.stringify({
        success: true,
        data: [
          {
            id: 'c1',
            email: 'a@example.com',
            frostdeployProjectId: 'p1',
            siteUrl: 'https://shop.example.com',
            createdAt: '2026-01-01T00:00:00.000Z',
            ...overrides,
          },
        ],
      }),
      { status: 200 },
    );
  }

  beforeEach(() => {
    db = makeDb();
    portalAdminFetch.mockReset();
    getCmsStatus.mockReset();
    applyServerCaddyConfig.mockReset();
    applyServerCaddyConfig.mockResolvedValue(undefined);
  });

  // CMS-F3: отзыв снимает frame-ancestors — сайт возвращается к XFO DENY сразу.
  it('re-applies the Caddy config after a revoke', async () => {
    seedProject(db);
    setPortalApiKey(db, 'p1');
    portalAdminFetch
      .mockResolvedValueOnce(mockClientList())
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { deleted: true } }), { status: 200 }),
      );

    const res = await makeApp(db).request('/api/projects/p1/portal-key', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(applyServerCaddyConfig).toHaveBeenCalledWith(db, 'local', expect.anything());
  });

  it('deletes the portal client and nulls the key hash (full revoke, no warning)', async () => {
    seedProject(db);
    const key = setPortalApiKey(db, 'p1');
    expect(key).not.toBeNull();
    portalAdminFetch
      .mockResolvedValueOnce(mockClientList())
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { deleted: true } }), { status: 200 }),
      );

    const res = await makeApp(db).request('/api/projects/p1/portal-key', { method: 'DELETE' });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ success: true, data: { revoked: true } });

    expect(portalAdminFetch).toHaveBeenNthCalledWith(1, db, '/admin/clients');
    const [, path, init] = portalAdminFetch.mock.calls[1]!;
    expect(path).toBe('/admin/clients/c1');
    expect(init.method).toBe('DELETE');

    expect(verifyPortalApiKeyForProject(db, 'p1', key!)).toBe(false);
  });

  it('still nulls the key hash and returns a warning when the portal is not enabled', async () => {
    seedProject(db);
    const key = setPortalApiKey(db, 'p1');
    portalAdminFetch.mockRejectedValue(new Error('CMS_NOT_ENABLED'));

    const res = await makeApp(db).request('/api/projects/p1/portal-key', { method: 'DELETE' });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.revoked).toBe(true);
    expect(typeof body.data.warning).toBe('string');
    expect(verifyPortalApiKeyForProject(db, 'p1', key!)).toBe(false);
  });

  it('still nulls the key hash and returns a warning when the portal delete call fails', async () => {
    seedProject(db);
    const key = setPortalApiKey(db, 'p1');
    portalAdminFetch
      .mockResolvedValueOnce(mockClientList())
      .mockResolvedValueOnce(new Response('boom', { status: 500 }));

    const res = await makeApp(db).request('/api/projects/p1/portal-key', { method: 'DELETE' });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.revoked).toBe(true);
    expect(typeof body.data.warning).toBe('string');
    expect(verifyPortalApiKeyForProject(db, 'p1', key!)).toBe(false);
  });

  it('revokes with no warning when no matching portal client is found', async () => {
    seedProject(db);
    const key = setPortalApiKey(db, 'p1');
    portalAdminFetch.mockResolvedValueOnce(
      mockClientList({ frostdeployProjectId: 'other-project' }),
    );

    const res = await makeApp(db).request('/api/projects/p1/portal-key', { method: 'DELETE' });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ success: true, data: { revoked: true } });
    expect(verifyPortalApiKeyForProject(db, 'p1', key!)).toBe(false);
  });

  it('404s when the project does not exist', async () => {
    const res = await makeApp(db).request('/api/projects/missing/portal-key', {
      method: 'DELETE',
    });
    const body = await res.json();

    expect(res.status).toBe(404);
    expect(body.error.code).toBe('NOT_FOUND');
    expect(portalAdminFetch).not.toHaveBeenCalled();
  });
});

/**
 * CMS-F31 (живой прогон CMS 2026-09-07). Токен для портала: откуда берётся и
 * почему проверяется ДО создания клиента.
 *
 * Что случилось живьём. Я выдал доступ, вставив в поле протухший PAT. Панель
 * приняла его молча и показала успех. Клиент завёлся, вход работал — а
 * редактор встретил владельца сайта фразой «Не удалось загрузить коллекции —
 * попробуйте позже» и парой `502`; в журнале портала — `GitHub API error …
 * 401 Unauthorized`. Хуже всего слово «позже»: оно обещает, что само пройдёт,
 * а мёртвый токен сам не оживёт.
 *
 * Вторая половина находки: панель в этот момент ДЕРЖАЛА свой рабочий PAT со
 * сроком до 29.09 и отслеживаемым `github_pat_valid`. То есть у неё был
 * годный токен, и она всё равно требовала вставить второй руками.
 */
describe('CMS-F31 — токен портала: подстановка и проверка', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    portalAdminFetch.mockReset();
    getCmsStatus.mockReset();
    applyServerCaddyConfig.mockReset();
    applyServerCaddyConfig.mockResolvedValue(undefined);
    repoReadableWith.mockReset();
    repoReadableWith.mockResolvedValue({ ok: true });
  });

  function readyPortal() {
    setSetting(db, 'platform_domain', 'example.com');
    portalAdminFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { id: 'c1' } }), { status: 201 }),
      );
    getCmsStatus.mockResolvedValue({ enabled: true, active: true, url: 'https://cms.example.com' });
  }

  const grant = (body: unknown) =>
    makeApp(db).request('/api/projects/p1/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('без поля берёт PAT, уже сохранённый в настройках панели', async () => {
    seedProject(db);
    setSetting(db, 'github_pat', 'stored-pat-value');
    readyPortal();

    const res = await grant({ email: 'client@example.com' });

    expect(res.status).toBe(200);
    // Именно сохранённый токен уехал в портал, а не пустая строка.
    const sent = JSON.parse(portalAdminFetch.mock.calls[1]![2].body as string) as {
      githubPat: string;
    };
    expect(sent.githubPat).toBe('stored-pat-value');
    expect(repoReadableWith).toHaveBeenCalledWith(
      'https://github.com/acme/shop',
      'stored-pat-value',
    );
  });

  it('явный токен из формы побеждает сохранённый', async () => {
    seedProject(db);
    setSetting(db, 'github_pat', 'stored-pat-value');
    readyPortal();

    const res = await grant({ email: 'client@example.com', githubPat: 'explicit-pat' });

    expect(res.status).toBe(200);
    const sent = JSON.parse(portalAdminFetch.mock.calls[1]![2].body as string) as {
      githubPat: string;
    };
    expect(sent.githubPat).toBe('explicit-pat');
  });

  it('мёртвый токен отвергается ДО создания клиента', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');
    getCmsStatus.mockResolvedValue({ enabled: true, active: true, url: 'https://cms.example.com' });
    portalAdminFetch.mockResolvedValue(new Response(JSON.stringify({ data: [] }), { status: 200 }));
    repoReadableWith.mockResolvedValue({
      ok: false,
      status: 401,
      reason: 'токен не принят GitHub',
    });

    const res = await grant({ email: 'client@example.com', githubPat: 'dead-pat' });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('GITHUB_AUTH');
    expect(body.error.message).toContain('токен не принят GitHub');
    // Главное: клиента НЕ создали — второго вызова портала (POST) не было.
    expect(portalAdminFetch.mock.calls.filter((c) => c[1] === 'POST')).toHaveLength(0);
  });

  it('когда токена нет нигде — отказ объясняет, куда его положить', async () => {
    seedProject(db);
    setSetting(db, 'platform_domain', 'example.com');
    getCmsStatus.mockResolvedValue({ enabled: true, active: true, url: 'https://cms.example.com' });
    portalAdminFetch.mockResolvedValue(new Response(JSON.stringify({ data: [] }), { status: 200 }));

    const res = await grant({ email: 'client@example.com' });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain('Настройки');
  });
});
