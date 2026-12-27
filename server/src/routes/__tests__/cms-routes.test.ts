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

// Task 3/9: routes wiring the cms-service built in Task 2 plus the Task 9
// client-management endpoints. Only cms-service's network/executor-touching
// functions are mocked — everything else (db, settings-service,
// caddy-service's portalDomainSite, project-service's getProject/
// revokePortalApiKey) is real, so enrichment and revoke reflect actual
// behavior instead of a second, drifting mock (same approach as
// grant-access-route.test.ts).
const enableCms = vi.hoisted(() => vi.fn());
const disableCms = vi.hoisted(() => vi.fn());
const getCmsStatus = vi.hoisted(() => vi.fn());
const portalAdminFetch = vi.hoisted(() => vi.fn());
const restartCms = vi.hoisted(() => vi.fn());

vi.mock('../../services/cms-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/cms-service.js')>();
  return { ...actual, enableCms, disableCms, getCmsStatus, portalAdminFetch, restartCms };
});

const cmsRoutes = (await import('../cms.js')).default;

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
  app.route('/api/cms', cmsRoutes);
  return app;
}

/** Seeds a local server + one project so getProject/revokePortalApiKey have something real to work with. */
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

describe('cms routes', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    enableCms.mockReset();
    disableCms.mockReset();
    getCmsStatus.mockReset();
    portalAdminFetch.mockReset();
    restartCms.mockReset();
  });

  describe('GET /status', () => {
    it('returns the service status plus platformDomainSet: true when a domain is configured', async () => {
      setSetting(db, 'platform_domain', 'example.com');
      getCmsStatus.mockResolvedValue({
        enabled: true,
        active: true,
        url: 'https://cms.example.com',
      });

      const res = await makeApp(db).request('/api/cms/status');

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        success: true,
        data: {
          enabled: true,
          active: true,
          url: 'https://cms.example.com',
          platformDomainSet: true,
        },
      });
      expect(getCmsStatus).toHaveBeenCalledWith(db);
    });

    it('reports platformDomainSet: false when no platform domain is set', async () => {
      getCmsStatus.mockResolvedValue({ enabled: false, active: false, url: null });

      const res = await makeApp(db).request('/api/cms/status');
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data.platformDomainSet).toBe(false);
      expect(body.data.url).toBeNull();
    });

    it('reports platformDomainSet: false for a bare-IP platform_domain (unroutable, no cms.<IP>)', async () => {
      setSetting(db, 'platform_domain', '203.31.40.195');
      getCmsStatus.mockResolvedValue({ enabled: false, active: false, url: null });

      const res = await makeApp(db).request('/api/cms/status');
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data.platformDomainSet).toBe(false);
    });

    it('passes through a caddyWarning from the service unchanged', async () => {
      getCmsStatus.mockResolvedValue({
        enabled: true,
        active: true,
        url: null,
        caddyWarning: 'caddy reload failed',
      });

      const res = await makeApp(db).request('/api/cms/status');
      const body = await res.json();

      expect(body.data.caddyWarning).toBe('caddy reload failed');
    });
  });

  describe('POST /enable', () => {
    it('calls enableCms and returns its result as 200', async () => {
      enableCms.mockResolvedValue({ enabled: true, active: true, url: null });

      const res = await makeApp(db).request('/api/cms/enable', { method: 'POST' });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        success: true,
        data: { enabled: true, active: true, url: null },
      });
      expect(enableCms).toHaveBeenCalledWith(db);
    });

    it('returns 502 with the error message when activation fails (healthcheck)', async () => {
      enableCms.mockRejectedValue(new Error('fd-portal did not become healthy after restart'));

      const res = await makeApp(db).request('/api/cms/enable', { method: 'POST' });
      const body = await res.json();

      expect(res.status).toBe(502);
      expect(body.success).toBe(false);
      expect(body.error.message).toBe('fd-portal did not become healthy after restart');
    });
  });

  describe('POST /disable', () => {
    it('calls disableCms and returns its result as 200', async () => {
      disableCms.mockResolvedValue({ enabled: false, active: false, url: null });

      const res = await makeApp(db).request('/api/cms/disable', { method: 'POST' });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        success: true,
        data: { enabled: false, active: false, url: null },
      });
      expect(disableCms).toHaveBeenCalledWith(db);
    });
  });

  describe('GET /clients', () => {
    it('lists the portal clients enriched with projectName, null when the project is gone', async () => {
      seedProject(db);
      portalAdminFetch.mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: 'c1',
                email: 'a@example.com',
                frostdeployProjectId: 'p1',
                siteUrl: 'https://shop.example.com',
                createdAt: '2026-01-01T00:00:00.000Z',
              },
              {
                id: 'c2',
                email: 'b@example.com',
                frostdeployProjectId: 'missing-project',
                siteUrl: 'https://other.example.com',
                createdAt: '2026-01-02T00:00:00.000Z',
              },
            ],
          }),
          { status: 200 },
        ),
      );

      const res = await makeApp(db).request('/api/cms/clients');
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.data).toEqual([
        expect.objectContaining({ id: 'c1', projectName: 'shop' }),
        expect.objectContaining({ id: 'c2', projectName: null }),
      ]);
      expect(portalAdminFetch).toHaveBeenCalledWith(db, '/admin/clients');
    });

    /**
     * §5.3: подкаталог сайта клиент получает один раз, на выдаче доступа.
     * Сменился rootDir — клиент ломается молча (все пути GitHub мимо), и до
     * этой пары полей панель не могла даже УЗНАТЬ о расхождении.
     */
    it('показывает расхождение подкаталога с rootDir проекта', async () => {
      seedProject(db, { rootDir: 'website' });
      portalAdminFetch.mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: 'c1',
                email: 'a@example.com',
                frostdeployProjectId: 'p1',
                siteUrl: 'https://shop.example.com',
                contentRoot: 'old-site',
                createdAt: '2026-01-01T00:00:00.000Z',
              },
              {
                id: 'c2',
                email: 'b@example.com',
                frostdeployProjectId: 'missing-project',
                siteUrl: 'https://other.example.com',
                contentRoot: 'whatever',
                createdAt: '2026-01-02T00:00:00.000Z',
              },
            ],
          }),
          { status: 200 },
        ),
      );

      const res = await makeApp(db).request('/api/cms/clients');
      const body = await res.json();

      expect(body.data[0]).toEqual(
        expect.objectContaining({ expectedContentRoot: 'website', contentRootStale: true }),
      );
      // Проекта нет — правильного значения не существует, это не «протух».
      expect(body.data[1]).toEqual(expect.objectContaining({ contentRootStale: false }));
    });

    it('409s with CMS_NOT_ENABLED when the portal token is missing', async () => {
      portalAdminFetch.mockRejectedValue(new Error('CMS_NOT_ENABLED'));

      const res = await makeApp(db).request('/api/cms/clients');
      const body = await res.json();

      expect(res.status).toBe(409);
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('CMS_NOT_ENABLED');
    });

    it('502s when the portal responds with an error', async () => {
      portalAdminFetch.mockResolvedValue(new Response('boom', { status: 500 }));

      const res = await makeApp(db).request('/api/cms/clients');
      const body = await res.json();

      expect(res.status).toBe(502);
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('PORTAL_ERROR');
      expect(body.error.message).toContain('boom');
    });
  });

  /**
   * Починка того же расхождения. Отчёт возвращается ЦЕЛИКОМ и с 200:
   * выключенный портал — строка отчёта (`unavailable`), а не ошибка запроса,
   * ровно как у синхронизации siteUrl при смене домена платформы.
   */
  describe('POST /sync-content-roots', () => {
    it('отдаёт отчёт даже когда портал выключен', async () => {
      const res = await makeApp(db).request('/api/cms/sync-content-roots', { method: 'POST' });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.data).toEqual(
        expect.objectContaining({
          updated: 0,
          skipped: 0,
          failed: [],
          unavailable: expect.any(String),
        }),
      );
    });
  });

  describe('POST /clients/:id/reset-password', () => {
    it('generates a password, PATCHes the portal, and returns it once', async () => {
      portalAdminFetch.mockResolvedValue(
        new Response(JSON.stringify({ success: true, data: { id: 'c1' } }), { status: 200 }),
      );

      const res = await makeApp(db).request('/api/cms/clients/c1/reset-password', {
        method: 'POST',
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(typeof body.data.password).toBe('string');
      expect(body.data.password.length).toBeGreaterThanOrEqual(10);

      expect(portalAdminFetch).toHaveBeenCalledTimes(1);
      const [calledDb, path, init] = portalAdminFetch.mock.calls[0]!;
      expect(calledDb).toBe(db);
      expect(path).toBe('/admin/clients/c1/password');
      expect(init.method).toBe('PATCH');
      expect(JSON.parse(init.body as string)).toEqual({ password: body.data.password });
    });

    it('404s when the portal reports no such client', async () => {
      portalAdminFetch.mockResolvedValue(
        new Response(
          JSON.stringify({ success: false, error: { code: 'NOT_FOUND', message: 'no' } }),
          { status: 404 },
        ),
      );

      const res = await makeApp(db).request('/api/cms/clients/missing/reset-password', {
        method: 'POST',
      });
      const body = await res.json();

      expect(res.status).toBe(404);
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('NOT_FOUND');
    });

    it('409s with CMS_NOT_ENABLED when the portal token is missing', async () => {
      portalAdminFetch.mockRejectedValue(new Error('CMS_NOT_ENABLED'));

      const res = await makeApp(db).request('/api/cms/clients/c1/reset-password', {
        method: 'POST',
      });
      const body = await res.json();

      expect(res.status).toBe(409);
      expect(body.error.code).toBe('CMS_NOT_ENABLED');
    });
  });

  describe('DELETE /clients/:id', () => {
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

    it('deletes the client in the portal and revokes the project portal-key', async () => {
      seedProject(db);
      const key = setPortalApiKey(db, 'p1');
      expect(key).not.toBeNull();
      portalAdminFetch
        .mockResolvedValueOnce(mockClientList())
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ success: true, data: { deleted: true } }), { status: 200 }),
        );

      const res = await makeApp(db).request('/api/cms/clients/c1', { method: 'DELETE' });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toEqual({ success: true, data: { deleted: true } });

      expect(portalAdminFetch).toHaveBeenNthCalledWith(1, db, '/admin/clients');
      const [, path, init] = portalAdminFetch.mock.calls[1]!;
      expect(path).toBe('/admin/clients/c1');
      expect(init.method).toBe('DELETE');

      expect(verifyPortalApiKeyForProject(db, 'p1', key!)).toBe(false);
    });

    it('returns a warning instead of failing when the project no longer exists', async () => {
      portalAdminFetch
        .mockResolvedValueOnce(mockClientList({ frostdeployProjectId: 'missing-project' }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ success: true, data: { deleted: true } }), { status: 200 }),
        );

      const res = await makeApp(db).request('/api/cms/clients/c1', { method: 'DELETE' });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.data.deleted).toBe(true);
      expect(typeof body.data.warning).toBe('string');
    });

    it('404s when the client id is not in the portal list', async () => {
      portalAdminFetch.mockResolvedValueOnce(mockClientList());

      const res = await makeApp(db).request('/api/cms/clients/does-not-exist', {
        method: 'DELETE',
      });
      const body = await res.json();

      expect(res.status).toBe(404);
      expect(body.error.code).toBe('NOT_FOUND');
    });

    it('502s when the portal delete call fails after a successful list', async () => {
      portalAdminFetch
        .mockResolvedValueOnce(mockClientList())
        .mockResolvedValueOnce(new Response('boom', { status: 500 }));

      const res = await makeApp(db).request('/api/cms/clients/c1', { method: 'DELETE' });
      const body = await res.json();

      expect(res.status).toBe(502);
      expect(body.error.code).toBe('PORTAL_ERROR');
    });

    it('409s with CMS_NOT_ENABLED when the portal token is missing', async () => {
      portalAdminFetch.mockRejectedValue(new Error('CMS_NOT_ENABLED'));

      const res = await makeApp(db).request('/api/cms/clients/c1', { method: 'DELETE' });
      const body = await res.json();

      expect(res.status).toBe(409);
      expect(body.error.code).toBe('CMS_NOT_ENABLED');
    });
  });

  describe('POST /restart', () => {
    it('restarts fd-portal via the executor', async () => {
      restartCms.mockResolvedValue(undefined);

      const res = await makeApp(db).request('/api/cms/restart', { method: 'POST' });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toEqual({ success: true });
      expect(restartCms).toHaveBeenCalledTimes(1);
    });

    it('500s with the error message when restart fails', async () => {
      restartCms.mockRejectedValue(new Error('systemctl failed'));

      const res = await makeApp(db).request('/api/cms/restart', { method: 'POST' });
      const body = await res.json();

      expect(res.status).toBe(500);
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('CMS_RESTART_FAILED');
      expect(body.error.message).toBe('systemctl failed');
    });
  });
});
