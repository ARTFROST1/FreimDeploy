import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';
import * as contentService from '../../services/content-service.js';
import type { ContentSchemaDocument } from '../../services/content-service.js';
import * as entriesService from '../../services/entries-service.js';
import * as frostdeployClient from '../../services/frostdeploy-client.js';
import { GithubConflictError } from '../../lib/github-content.js';
import { encrypt } from '../../lib/crypto.js';
import { createSession } from '../../services/session-service.js';
import { sessionCookieName } from '../../lib/session-cookie.js';
import { createSessionAuthMiddleware } from '../../middleware/session-auth.js';
import { createEntriesRouter } from '../entries.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../db/migrations');
const ENCRYPTION_KEY = 'k'.repeat(32);

const PRODUCT_ITEM_SCHEMA = {
  type: 'object',
  properties: { title: { type: 'string' } },
  required: ['title'],
};

const PRODUCTS_CONTRACT = {
  label: 'Каталог товаров',
  dir: 'src/content/products',
  ext: '.md',
  routeBase: '/katalog',
  body: { enabled: true, format: 'markdown' as const, label: 'Подробное описание' },
  itemSchema: PRODUCT_ITEM_SCHEMA,
};

// `faq` is a `collections`-kind entry (not `entries`) — used to exercise the
// "404 for a collection that exists but isn't entries-kind" case.
const SCHEMA_DOC: ContentSchemaDocument = {
  version: 1,
  collections: { faq: { kind: 'array', filePath: 'src/content/home/faq.json', itemSchema: {} } },
  entries: { products: PRODUCTS_CONTRACT },
};

function makeApp() {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });

  db.insert(schema.portalClients)
    .values({
      id: 'client1',
      email: 'client@example.com',
      passwordHash: 'unused-here',
      frostdeployBaseUrl: 'http://localhost:9000',
      frostdeployProjectId: 'proj1',
      frostdeployApiKeyEncrypted: encrypt('fdkey', ENCRYPTION_KEY),
      githubPatEncrypted: encrypt('ghp_pat', ENCRYPTION_KEY),
      repoOwner: 'acme',
      repoName: 'demo',
      branch: 'main',
      siteUrl: 'https://demo.example.com',
    })
    .run();

  const app = new Hono<{ Variables: { db: DbClient; clientId: string } }>();
  app.use('/*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('/*', createSessionAuthMiddleware());
  app.route('/', createEntriesRouter(ENCRYPTION_KEY));
  return { app, db };
}

/** A REAL session row for `clientId`, plus the cookie header that presents it
 *  — same reasoning as content.test.ts's helper: sessions are stateful
 *  (portal_sessions), a self-minted token authenticates nothing. */
function sessionCookie(db: DbClient, clientId: string): string {
  const { token } = createSession(db, clientId);
  return `${sessionCookieName()}=${token}`;
}

describe('entries router', () => {
  let app: ReturnType<typeof makeApp>['app'];
  let db: ReturnType<typeof makeApp>['db'];

  beforeEach(() => {
    ({ app, db } = makeApp());
    vi.restoreAllMocks();
    contentService.clearContentSchemaCache();
    contentService.clearCollectionValueCache();
    vi.spyOn(contentService, 'fetchContentSchema').mockResolvedValue(SCHEMA_DOC);
  });

  function auth() {
    return { cookie: sessionCookie(db, 'client1') };
  }

  describe('GET /:collection', () => {
    it('returns 401 when unauthenticated', async () => {
      const res = await app.request('/products');
      expect(res.status).toBe(401);
    });

    it('returns the listing + contract on success', async () => {
      vi.spyOn(entriesService, 'listEntries').mockResolvedValue([
        { slug: 'chair', frontmatter: { title: 'Стул' }, hasBody: true, sha: 'sha1' },
      ]);

      const res = await app.request('/products', { headers: auth() });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        data: {
          entries: unknown[];
          contract: { label: string; routeBase: string; body: unknown };
        };
      };
      expect(body.success).toBe(true);
      expect(body.data.entries).toEqual([
        { slug: 'chair', frontmatter: { title: 'Стул' }, hasBody: true, sha: 'sha1' },
      ]);
      expect(body.data.contract).toEqual({
        label: PRODUCTS_CONTRACT.label,
        routeBase: PRODUCTS_CONTRACT.routeBase,
        body: PRODUCTS_CONTRACT.body,
      });
    });

    it('returns 404 for a `collections`-kind name (not entries)', async () => {
      const res = await app.request('/faq', { headers: auth() });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { success: boolean; error: { code: string } };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('NOT_FOUND');
    });

    it('returns 404 for a name absent from the schema entirely', async () => {
      const res = await app.request('/nope', { headers: auth() });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('NOT_FOUND');
    });

    it('maps InvalidContractError to 422', async () => {
      vi.spyOn(entriesService, 'listEntries').mockRejectedValue(
        new entriesService.InvalidContractError(),
      );
      const res = await app.request('/products', { headers: auth() });
      expect(res.status).toBe(422);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('INVALID_CONTRACT');
    });
  });

  describe('GET /:collection/:slug', () => {
    it('returns 401 when unauthenticated', async () => {
      const res = await app.request('/products/chair');
      expect(res.status).toBe(401);
    });

    it('returns the entry detail on success', async () => {
      vi.spyOn(entriesService, 'readEntry').mockResolvedValue({
        slug: 'chair',
        frontmatter: { title: 'Стул' },
        hasBody: true,
        sha: 'sha1',
        body: 'Описание стула',
      });

      const res = await app.request('/products/chair', { headers: auth() });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; data: unknown };
      expect(body.data).toEqual({
        slug: 'chair',
        frontmatter: { title: 'Стул' },
        hasBody: true,
        sha: 'sha1',
        body: 'Описание стула',
      });
    });

    it('maps NotFoundError to 404', async () => {
      vi.spyOn(entriesService, 'readEntry').mockRejectedValue(new entriesService.NotFoundError());
      const res = await app.request('/products/nope', { headers: auth() });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('NOT_FOUND');
    });

    it('returns 404 for a `collections`-kind name (not entries) — guard identical to GET /:collection', async () => {
      const readSpy = vi.spyOn(entriesService, 'readEntry');
      const res = await app.request('/faq/x', { headers: auth() });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('NOT_FOUND');
      expect(readSpy).not.toHaveBeenCalled();
    });
  });

  describe('PUT /:collection (create)', () => {
    it('returns 401 when unauthenticated', async () => {
      const res = await app.request('/products', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ frontmatter: { title: 'Стул' }, body: '' }),
      });
      expect(res.status).toBe(401);
    });

    it('returns 400 BAD_REQUEST in the envelope (not a bare 500) for malformed JSON', async () => {
      const writeSpy = vi.spyOn(entriesService, 'writeEntry');
      const res = await app.request('/products', {
        method: 'PUT',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: 'not json',
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as {
        success: boolean;
        error: { code: string; message: string };
      };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('BAD_REQUEST');
      expect(body.error.message).toBe('Некорректное тело запроса');
      expect(writeSpy).not.toHaveBeenCalled();
    });

    it('creates, triggers a redeploy, and returns the slug', async () => {
      const writeSpy = vi.spyOn(entriesService, 'writeEntry').mockResolvedValue({ slug: 'stul' });
      const redeploySpy = vi.spyOn(frostdeployClient, 'triggerRedeploy').mockResolvedValue({
        deploymentId: 'd1',
        jobId: 'j1',
        coalesced: false,
      });

      const res = await app.request('/products', {
        method: 'PUT',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({ frontmatter: { title: 'Стул' }, body: 'Описание' }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        data: { slug: string; redeploy: unknown; redeployError?: string };
      };
      expect(body.success).toBe(true);
      expect(body.data.slug).toBe('stul');
      expect(body.data.redeploy).toEqual({ deploymentId: 'd1', jobId: 'j1', coalesced: false });
      expect(body.data.redeployError).toBeUndefined();
      expect(writeSpy).toHaveBeenCalledWith(
        expect.anything(),
        ENCRYPTION_KEY,
        'products',
        null,
        { title: 'Стул' },
        'Описание',
      );
      expect(redeploySpy).toHaveBeenCalledTimes(1);
    });

    it('does NOT redeploy when frontmatter.draft is true', async () => {
      vi.spyOn(entriesService, 'writeEntry').mockResolvedValue({ slug: 'stul' });
      const redeploySpy = vi.spyOn(frostdeployClient, 'triggerRedeploy');

      const res = await app.request('/products', {
        method: 'PUT',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({ frontmatter: { title: 'Стул', draft: true }, body: '' }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; data: { slug: string } };
      expect(body.success).toBe(true);
      expect(body.data.slug).toBe('stul');
      expect(redeploySpy).not.toHaveBeenCalled();
    });

    it('reports a redeployError (still 200) when triggerRedeploy fails after a successful write', async () => {
      vi.spyOn(entriesService, 'writeEntry').mockResolvedValue({ slug: 'stul' });
      vi.spyOn(frostdeployClient, 'triggerRedeploy').mockRejectedValue(
        new Error('FrostDeploy unreachable'),
      );

      const res = await app.request('/products', {
        method: 'PUT',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({ frontmatter: { title: 'Стул' }, body: '' }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        data: { slug: string; redeploy: unknown; redeployError?: string };
      };
      expect(body.success).toBe(true);
      expect(body.data.redeploy).toBeNull();
      expect(body.data.redeployError).toBe(
        'Не удалось запустить пересборку — сайт обновится позже',
      );
    });

    it('returns 400 VALIDATION with fields when writeEntry rejects the frontmatter', async () => {
      vi.spyOn(entriesService, 'writeEntry').mockRejectedValue(
        new entriesService.EntryValidationError([{ path: '/title', message: 'обязательное поле' }]),
      );
      const redeploySpy = vi.spyOn(frostdeployClient, 'triggerRedeploy');

      const res = await app.request('/products', {
        method: 'PUT',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({ frontmatter: {}, body: '' }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as {
        success: boolean;
        error: { code: string; message: string; fields: Array<{ path: string; message: string }> };
      };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('VALIDATION');
      expect(body.error.message).toBe('Исправьте 1 поле');
      expect(body.error.fields).toEqual([{ path: '/title', message: 'обязательное поле' }]);
      expect(redeploySpy).not.toHaveBeenCalled();
    });

    it('returns 404 for a `collections`-kind name (not entries)', async () => {
      const res = await app.request('/faq', {
        method: 'PUT',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({ frontmatter: { title: 'x' }, body: '' }),
      });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('NOT_FOUND');
    });
  });

  describe('PUT /:collection/:slug (update)', () => {
    it('returns 401 when unauthenticated', async () => {
      const res = await app.request('/products/stul', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ frontmatter: { title: 'Стул' }, body: '', sha: 'sha1' }),
      });
      expect(res.status).toBe(401);
    });

    it('returns 400 BAD_REQUEST in the envelope (not a bare 500) for malformed JSON', async () => {
      const writeSpy = vi.spyOn(entriesService, 'writeEntry');
      const res = await app.request('/products/stul', {
        method: 'PUT',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: 'not json',
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as {
        success: boolean;
        error: { code: string; message: string };
      };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('BAD_REQUEST');
      expect(body.error.message).toBe('Некорректное тело запроса');
      expect(writeSpy).not.toHaveBeenCalled();
    });

    // R-1 (Task 7 review, obligatory): an update without `sha` must be a hard
    // 400 — otherwise last-write-wins silently overwrites someone else's edit.
    it('returns 400 SHA_REQUIRED when the body omits sha', async () => {
      const writeSpy = vi.spyOn(entriesService, 'writeEntry');

      const res = await app.request('/products/stul', {
        method: 'PUT',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({ frontmatter: { title: 'Стул' }, body: '' }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as {
        success: boolean;
        error: { code: string; message: string };
      };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('SHA_REQUIRED');
      expect(body.error.message).toBe(
        'Не хватает версии записи — обновите список и попробуйте ещё раз',
      );
      expect(writeSpy).not.toHaveBeenCalled();
    });

    it('updates, triggers a redeploy, and returns the slug when sha is present', async () => {
      const writeSpy = vi.spyOn(entriesService, 'writeEntry').mockResolvedValue({ slug: 'stul' });
      const redeploySpy = vi.spyOn(frostdeployClient, 'triggerRedeploy').mockResolvedValue({
        deploymentId: 'd1',
        jobId: 'j1',
        coalesced: false,
      });

      const res = await app.request('/products/stul', {
        method: 'PUT',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({ frontmatter: { title: 'Стул' }, body: 'Описание', sha: 'sha1' }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        data: { slug: string; redeploy: unknown };
      };
      expect(body.success).toBe(true);
      expect(body.data.slug).toBe('stul');
      expect(body.data.redeploy).toEqual({ deploymentId: 'd1', jobId: 'j1', coalesced: false });
      expect(writeSpy).toHaveBeenCalledWith(
        expect.anything(),
        ENCRYPTION_KEY,
        'products',
        'stul',
        { title: 'Стул' },
        'Описание',
        'sha1',
      );
      expect(redeploySpy).toHaveBeenCalledTimes(1);
    });

    // B2 (final review): unlike create, an UPDATE with draft:true still
    // redeploys — draft:true on an existing entry means "unpublish this",
    // which must take the page down off the live site just as reliably as
    // publishing put it up. Skipping redeploy here was the bug: an
    // "unpublished" product stayed live indefinitely because nothing ever
    // triggered a rebuild.
    it('STILL redeploys when frontmatter.draft is true (unpublish)', async () => {
      vi.spyOn(entriesService, 'writeEntry').mockResolvedValue({ slug: 'stul' });
      const redeploySpy = vi.spyOn(frostdeployClient, 'triggerRedeploy').mockResolvedValue({
        deploymentId: 'd1',
        jobId: 'j1',
        coalesced: false,
      });

      const res = await app.request('/products/stul', {
        method: 'PUT',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({
          frontmatter: { title: 'Стул', draft: true },
          body: '',
          sha: 'sha1',
        }),
      });

      expect(res.status).toBe(200);
      expect(redeploySpy).toHaveBeenCalledTimes(1);
    });

    it('still redeploys (reporting redeployError, still 200) when draft:true and triggerRedeploy fails', async () => {
      vi.spyOn(entriesService, 'writeEntry').mockResolvedValue({ slug: 'stul' });
      vi.spyOn(frostdeployClient, 'triggerRedeploy').mockRejectedValue(
        new Error('FrostDeploy unreachable'),
      );

      const res = await app.request('/products/stul', {
        method: 'PUT',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({
          frontmatter: { title: 'Стул', draft: true },
          body: '',
          sha: 'sha1',
        }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        data: { slug: string; redeploy: unknown; redeployError?: string };
      };
      expect(body.success).toBe(true);
      expect(body.data.redeploy).toBeNull();
      expect(body.data.redeployError).toBe(
        'Не удалось запустить пересборку — сайт обновится позже',
      );
    });

    it('maps a GithubConflictError (stale sha) to 409', async () => {
      vi.spyOn(entriesService, 'writeEntry').mockRejectedValue(
        new GithubConflictError('Файл изменился в репозитории с момента открытия формы'),
      );
      const redeploySpy = vi.spyOn(frostdeployClient, 'triggerRedeploy');

      const res = await app.request('/products/stul', {
        method: 'PUT',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({ frontmatter: { title: 'Стул' }, body: '', sha: 'stale-sha' }),
      });

      expect(res.status).toBe(409);
      const body = (await res.json()) as { success: boolean; error: { code: string } };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('CONFLICT');
      expect(redeploySpy).not.toHaveBeenCalled();
    });

    it('returns 404 for a `collections`-kind name (not entries) — guard identical to PUT /:collection', async () => {
      const writeSpy = vi.spyOn(entriesService, 'writeEntry');
      const res = await app.request('/faq/x', {
        method: 'PUT',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({ frontmatter: { title: 'x' }, body: '', sha: 'sha1' }),
      });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('NOT_FOUND');
      expect(writeSpy).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /:collection/:slug', () => {
    it('returns 401 when unauthenticated', async () => {
      const res = await app.request('/products/stul', { method: 'DELETE' });
      expect(res.status).toBe(401);
    });

    it('deletes and always triggers a redeploy on success', async () => {
      const deleteSpy = vi.spyOn(entriesService, 'deleteEntry').mockResolvedValue(undefined);
      const redeploySpy = vi.spyOn(frostdeployClient, 'triggerRedeploy').mockResolvedValue({
        deploymentId: 'd1',
        jobId: 'j1',
        coalesced: false,
      });

      const res = await app.request('/products/stul', {
        method: 'DELETE',
        headers: auth(),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        data: { deleted: boolean; redeploy: unknown };
      };
      expect(body.success).toBe(true);
      expect(body.data.deleted).toBe(true);
      expect(body.data.redeploy).toEqual({ deploymentId: 'd1', jobId: 'j1', coalesced: false });
      // sha не передан — контракт Task 8 в неприкосновенности: уже выкаченный
      // клиент шлёт голый DELETE и обязан работать как раньше.
      expect(deleteSpy).toHaveBeenCalledWith(
        expect.anything(),
        ENCRYPTION_KEY,
        'products',
        'stul',
        undefined,
      );
      expect(redeploySpy).toHaveBeenCalledTimes(1);
    });

    /** §5.3: удаление сносило версию, которой удаляющий мог не видеть. */
    it('прокидывает ?sha= в сервис — удаляем именно ту версию, что показали', async () => {
      const deleteSpy = vi.spyOn(entriesService, 'deleteEntry').mockResolvedValue(undefined);
      vi.spyOn(frostdeployClient, 'triggerRedeploy').mockResolvedValue({
        deploymentId: 'd1',
        jobId: 'j1',
        coalesced: false,
      });

      const res = await app.request('/products/stul?sha=sha-form', {
        method: 'DELETE',
        headers: auth(),
      });

      expect(res.status).toBe(200);
      expect(deleteSpy).toHaveBeenCalledWith(
        expect.anything(),
        ENCRYPTION_KEY,
        'products',
        'stul',
        'sha-form',
      );
    });

    it('maps NotFoundError to 404', async () => {
      vi.spyOn(entriesService, 'deleteEntry').mockRejectedValue(new entriesService.NotFoundError());
      const res = await app.request('/products/nope', { method: 'DELETE', headers: auth() });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('NOT_FOUND');
    });

    it('returns 404 for a `collections`-kind name (not entries)', async () => {
      const res = await app.request('/faq/x', { method: 'DELETE', headers: auth() });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('NOT_FOUND');
    });
  });
});
