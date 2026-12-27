import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';
import * as github from '../../lib/github-content.js';
import * as frostdeployClient from '../../services/frostdeploy-client.js';
import * as contentService from '../../services/content-service.js';
import { encrypt } from '../../lib/crypto.js';
import { createSession } from '../../services/session-service.js';
import { sessionCookieName } from '../../lib/session-cookie.js';
import { createSessionAuthMiddleware } from '../../middleware/session-auth.js';
import { createContentRouter } from '../content.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../db/migrations');
const ENCRYPTION_KEY = 'k'.repeat(32);

const FAQ_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    question: { type: 'string' },
    answer: { type: 'string' },
  },
  required: ['id', 'question', 'answer'],
};

const SCHEMA_DOC = {
  version: 1,
  collections: {
    faq: { kind: 'array', filePath: 'src/content/home/faq.json', itemSchema: FAQ_ITEM_SCHEMA },
  },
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
  app.route('/', createContentRouter(ENCRYPTION_KEY));
  return { app, db };
}

/** A REAL session row for `clientId`, plus the cookie header that presents it.
 *  Sessions are stateful now (portal_sessions), so a test cannot mint a
 *  self-contained token any more — which is exactly the property the change
 *  bought: a token with no row behind it authenticates nothing. */
function sessionCookie(db: DbClient, clientId: string): string {
  const { token } = createSession(db, clientId);
  return `${sessionCookieName()}=${token}`;
}

describe('content router', () => {
  let app: ReturnType<typeof makeApp>['app'];
  let db: ReturnType<typeof makeApp>['db'];

  beforeEach(() => {
    ({ app, db } = makeApp());
    vi.restoreAllMocks();
    contentService.clearContentSchemaCache();
    contentService.clearCollectionValueCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('GET /:collection returns 401 when unauthenticated', async () => {
    const res = await app.request('/faq');
    expect(res.status).toBe(401);
  });

  it('GET /:collection returns schema + live value when there is no draft', async () => {
    vi.spyOn(github, 'getFileContents').mockImplementation(async (_owner, _repo, path) => {
      if (path === 'content.schema.json') {
        return { content: JSON.stringify(SCHEMA_DOC), sha: 'schema-sha' };
      }
      return {
        content: JSON.stringify([{ id: 'q1', question: 'Как?', answer: 'Так.' }]),
        sha: 'faq-sha',
      };
    });

    const res = await app.request('/faq', { headers: { cookie: sessionCookie(db, 'client1') } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: { kind: string; schema: unknown; value: unknown; hasDraft: boolean };
    };
    expect(body.success).toBe(true);
    expect(body.data.kind).toBe('array');
    expect(body.data.schema).toEqual(FAQ_ITEM_SCHEMA);
    expect(body.data.value).toEqual([{ id: 'q1', question: 'Как?', answer: 'Так.' }]);
    expect(body.data.hasDraft).toBe(false);
  });

  // CMS-F5: редактор грузил N коллекций последовательными GET /:collection,
  // каждый из которых заново тянул схему — 10-13 секунд сплошного спиннера.
  // Батч отдаёт ВСЁ за один HTTP-запрос: 1 схема + параллельные чтения файлов.
  describe('GET / — батч всех коллекций', () => {
    const TWO_COLLECTIONS = {
      version: 1,
      collections: {
        faq: { kind: 'array', filePath: 'src/content/home/faq.json', itemSchema: FAQ_ITEM_SCHEMA },
        rating: {
          kind: 'singleton',
          filePath: 'src/content/home/rating.json',
          singletonKey: 'main',
          itemSchema: { type: 'object', properties: { value: { type: 'number' } } },
        },
      },
    };

    it('отдаёт все коллекции: значения, черновики, kind/schema — за 1 схему + N файлов', async () => {
      const spy = vi.spyOn(github, 'getFileContents').mockImplementation(async (_o, _r, path) => {
        if (path === 'content.schema.json') {
          return { content: JSON.stringify(TWO_COLLECTIONS), sha: 'schema-sha' };
        }
        if (path === 'src/content/home/faq.json') {
          return { content: JSON.stringify([{ id: 'q1', question: 'К', answer: 'Т' }]), sha: 'f' };
        }
        if (path === 'src/content/home/rating.json') {
          return { content: JSON.stringify({ main: { value: 4.9 } }), sha: 'r' };
        }
        throw new Error(`unexpected path ${path}`);
      });
      contentService.saveDraft(db, 'client1', 'faq', [{ id: 'q2', question: 'Ч', answer: 'О' }]);

      const res = await app.request('/', { headers: { cookie: sessionCookie(db, 'client1') } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        data: Record<string, { kind: string; value: unknown; hasDraft: boolean; schema: unknown }>;
      };
      expect(body.success).toBe(true);
      // Черновик faq подменяет живое значение и НЕ ходит за файлом.
      expect(body.data['faq']).toMatchObject({
        kind: 'array',
        value: [{ id: 'q2', question: 'Ч', answer: 'О' }],
        hasDraft: true,
      });
      // Синглтон распакован по singletonKey.
      expect(body.data['rating']).toMatchObject({
        kind: 'singleton',
        value: { value: 4.9 },
        hasDraft: false,
      });
      // 1 схема + 1 файл (rating; faq закрыт черновиком).
      const paths = spy.mock.calls.map((call) => call[2]);
      expect(paths).toEqual(['content.schema.json', 'src/content/home/rating.json']);
    });

    // Ускорение портала, пакет 1: главный выигрыш холодного старта —
    // повторный вход в редактор не перечитывает ни схему, ни файлы коллекций.
    it('повторный батч в пределах TTL не ходит в GitHub вообще', async () => {
      const spy = vi.spyOn(github, 'getFileContents').mockImplementation(async (_o, _r, path) => {
        if (path === 'content.schema.json') {
          return { content: JSON.stringify(TWO_COLLECTIONS), sha: 'schema-sha' };
        }
        if (path === 'src/content/home/faq.json') return { content: '[]', sha: 'f' };
        if (path === 'src/content/home/rating.json') {
          return { content: JSON.stringify({ main: { value: 5 } }), sha: 'r' };
        }
        throw new Error(`unexpected path ${path}`);
      });
      const auth = { cookie: sessionCookie(db, 'client1') };

      const first = await app.request('/', { headers: auth });
      expect(first.status).toBe(200);
      const afterFirst = spy.mock.calls.length;
      expect(afterFirst).toBeGreaterThan(0);

      const second = await app.request('/', { headers: auth });
      expect(second.status).toBe(200);
      expect(spy.mock.calls.length).toBe(afterFirst);
      // и данные те же самые, не пустышка из кэша
      const body = (await second.json()) as { data: Record<string, { value: unknown }> };
      expect(body.data['rating']!.value).toEqual({ value: 5 });
    });

    it('401 без сессии', async () => {
      const res = await app.request('/');
      expect(res.status).toBe(401);
    });

    it('502 COLLECTION_LOAD_FAILED без утечки upstream-текста, когда файл коллекции не читается', async () => {
      vi.spyOn(github, 'getFileContents').mockImplementation(async (_o, _r, path) => {
        if (path === 'content.schema.json') {
          return { content: JSON.stringify(SCHEMA_DOC), sha: 'schema-sha' };
        }
        throw new Error('GitHub API error fetching faq.json: 404 Not Found');
      });

      const res = await app.request('/', { headers: { cookie: sessionCookie(db, 'client1') } });
      expect(res.status).toBe(502);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe('COLLECTION_LOAD_FAILED');
      expect(body.error.message).not.toContain('404');
    });
  });

  it('PUT /:collection with a valid draft saves it', async () => {
    vi.spyOn(github, 'getFileContents').mockResolvedValue({
      content: JSON.stringify(SCHEMA_DOC),
      sha: 'schema-sha',
    });

    const res = await app.request('/faq', {
      method: 'PUT',
      headers: { cookie: sessionCookie(db, 'client1'), 'content-type': 'application/json' },
      body: JSON.stringify({ value: [{ id: 'q1', question: 'Как?', answer: 'Так.' }] }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { saved: boolean } };
    expect(body.success).toBe(true);
    expect(body.data.saved).toBe(true);
  });

  it('PUT /:collection with an invalid draft returns 400 with field-bound russian errors', async () => {
    vi.spyOn(github, 'getFileContents').mockResolvedValue({
      content: JSON.stringify(SCHEMA_DOC),
      sha: 'schema-sha',
    });

    const res = await app.request('/faq', {
      method: 'PUT',
      headers: { cookie: sessionCookie(db, 'client1'), 'content-type': 'application/json' },
      body: JSON.stringify({ value: [{ id: 'q1', question: 'Как?' }] }), // missing "answer"
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      success: boolean;
      error: { code: string; message: string; fields: Array<{ path: string; message: string }> };
    };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('VALIDATION');
    expect(body.error.message).toBe('Исправьте 1 поле');
    expect(body.error.fields).toEqual([{ path: '/0/answer', message: 'обязательное поле' }]);
  });

  it('PUT /:collection without a session returns 401', async () => {
    const res = await app.request('/faq', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: [] }),
    });
    expect(res.status).toBe(401);
  });

  // M1 (deep-hunt): `validateCollectionValue` now throws InvalidContractError
  // for a schema whose `pattern` is a ReDoS vector — this handler had no
  // try/catch at all before that became possible, which would have surfaced
  // as a bare Hono 500 instead of the envelope shape every other failure here
  // uses.
  it('PUT /:collection returns 422 INVALID_CONTRACT (not a bare 500) for an unsafe schema pattern', async () => {
    const unsafeSchemaDoc = {
      version: 1,
      collections: {
        faq: {
          kind: 'array',
          filePath: 'src/content/home/faq.json',
          itemSchema: {
            type: 'object',
            properties: { id: { type: 'string', pattern: '^(a+)+$' } },
          },
        },
      },
    };
    vi.spyOn(github, 'getFileContents').mockResolvedValue({
      content: JSON.stringify(unsafeSchemaDoc),
      sha: 'schema-sha',
    });

    const res = await app.request('/faq', {
      method: 'PUT',
      headers: { cookie: sessionCookie(db, 'client1'), 'content-type': 'application/json' },
      body: JSON.stringify({ value: [{ id: 'q1' }] }),
    });

    expect(res.status).toBe(422);
    const body = (await res.json()) as { success: boolean; error: { code: string } };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('INVALID_CONTRACT');
  });

  // AUDIT finding: `schemaDoc.collections[name]` with a URL-controlled name
  // resolves inherited Object.prototype junk (e.g. "constructor") past the
  // `!collection` guard — must be a clean 404, not a 500 from downstream code
  // trying to use `Object.prototype.constructor` as a collection contract.
  it('GET /constructor (a prototype-chain property name) returns 404, not 500', async () => {
    vi.spyOn(github, 'getFileContents').mockResolvedValue({
      content: JSON.stringify(SCHEMA_DOC),
      sha: 'schema-sha',
    });

    const res = await app.request('/constructor', {
      headers: { cookie: sessionCookie(db, 'client1') },
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { success: boolean; error: { code: string } };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('NOT_FOUND');
  });

  // Was: "returns 400 (not 500) when a downstream await throws", asserting the
  // response carried GitHub's own message verbatim. That verbatim forwarding IS
  // the audit finding («Тексты ошибок GitHub/FrostDeploy пересылаются дословно»):
  // those strings are an oracle for repository paths, branch names and PAT state.
  // The requirement it was protecting — never a bare 500 — still holds, and the
  // upstream detail now goes to the server log instead.
  it('GET /:collection maps a downstream failure to 502 without leaking the upstream message', async () => {
    vi.spyOn(github, 'getFileContents').mockRejectedValue(
      new Error('GitHub 404: repos/acme/secret-repo/contents/x — Bad credentials'),
    );
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await app.request('/faq', { headers: { cookie: sessionCookie(db, 'client1') } });
    expect(res.status).toBe(502);
    const body = (await res.json()) as {
      success: boolean;
      error: { code: string; message: string };
    };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('COLLECTION_LOAD_FAILED');
    expect(body.error.message).toBe('Не удалось загрузить коллекцию — попробуйте позже');
    expect(body.error.message).not.toContain('secret-repo');
    expect(body.error.message).not.toContain('credentials');
    // …and the operator still gets the detail.
    expect(logged).toHaveBeenCalled();
  });

  describe('POST /:collection/publish', () => {
    async function saveDraft() {
      await app.request('/faq', {
        method: 'PUT',
        headers: { cookie: sessionCookie(db, 'client1'), 'content-type': 'application/json' },
        body: JSON.stringify({ value: [{ id: 'q1', question: 'Как?', answer: 'Так.' }] }),
      });
    }

    it('publishes and returns the redeploy result when both stages succeed', async () => {
      vi.spyOn(github, 'getFileContents')
        .mockResolvedValueOnce({ content: JSON.stringify(SCHEMA_DOC), sha: 'schema-sha' }) // PUT: schema
        .mockResolvedValueOnce({ content: JSON.stringify(SCHEMA_DOC), sha: 'schema-sha' }) // publish: schema
        .mockResolvedValueOnce({ content: '[]', sha: 'faq-sha' }); // publish: current file sha
      vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);
      vi.spyOn(frostdeployClient, 'triggerRedeploy').mockResolvedValue({
        deploymentId: 'd1',
        jobId: 'j1',
        coalesced: false,
      });

      await saveDraft();
      const res = await app.request('/faq/publish', {
        method: 'POST',
        headers: { cookie: sessionCookie(db, 'client1') },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        data: { value: unknown; redeploy: unknown; redeployError?: string };
      };
      expect(body.success).toBe(true);
      expect(body.data.redeploy).toEqual({ deploymentId: 'd1', jobId: 'j1', coalesced: false });
      expect(body.data.redeployError).toBeUndefined();
    });

    // AUDIT finding: publish (GitHub commit + draft clear) and redeploy used
    // to share one try/catch, so a redeploy failure returned 400 even though
    // the content WAS published — and a frontend retry would re-publish
    // (duplicate commit). Must report success with a redeployError instead.
    it('reports success with a redeployError when the redeploy stage fails, without re-throwing as a publish failure', async () => {
      vi.spyOn(github, 'getFileContents')
        .mockResolvedValueOnce({ content: JSON.stringify(SCHEMA_DOC), sha: 'schema-sha' }) // PUT: schema
        .mockResolvedValueOnce({ content: JSON.stringify(SCHEMA_DOC), sha: 'schema-sha' }) // publish: schema
        .mockResolvedValueOnce({ content: '[]', sha: 'faq-sha' }); // publish: current file sha
      const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);
      vi.spyOn(frostdeployClient, 'triggerRedeploy').mockRejectedValue(
        new Error('FrostDeploy unreachable'),
      );

      await saveDraft();
      const res = await app.request('/faq/publish', {
        method: 'POST',
        headers: { cookie: sessionCookie(db, 'client1') },
      });

      expect(res.status).toBe(200);
      expect(putSpy).toHaveBeenCalled(); // content WAS published
      const body = (await res.json()) as {
        success: boolean;
        data: { value: unknown; redeploy: unknown; redeployError?: string };
      };
      expect(body.success).toBe(true);
      expect(body.data.redeploy).toBeNull();
      // Fixed RU message, not the panel API's own string — same leak class as
      // the GitHub messages above.
      expect(body.data.redeployError).toBe(
        'Не удалось запустить пересборку — сайт обновится позже',
      );
    });

    // The PUT (save) path already blocks invalid drafts, but a draft saved
    // before this validation existed (or written directly to the DB) must
    // still be caught at publish time, in the same { code: 'VALIDATION',
    // fields } shape the frontend expects everywhere.
    it('returns the same VALIDATION/fields shape as PUT when the stored draft is invalid', async () => {
      vi.spyOn(github, 'getFileContents').mockResolvedValue({
        content: JSON.stringify(SCHEMA_DOC),
        sha: 'schema-sha',
      });
      const putSpy = vi.spyOn(github, 'putFileContents').mockResolvedValue(undefined);
      const redeploySpy = vi.spyOn(frostdeployClient, 'triggerRedeploy');

      // Bypass the PUT route's own validation to simulate a pre-existing
      // invalid draft landing in the DB (e.g. saved before this validation
      // existed).
      contentService.saveDraft(db, 'client1', 'faq', [{ id: 'q1', question: 'Как?' }]); // missing "answer"

      const res = await app.request('/faq/publish', {
        method: 'POST',
        headers: { cookie: sessionCookie(db, 'client1') },
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as {
        success: boolean;
        error: { code: string; message: string; fields: Array<{ path: string; message: string }> };
      };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('VALIDATION');
      expect(body.error.message).toBe('Исправьте 1 поле');
      expect(body.error.fields).toEqual([{ path: '/0/answer', message: 'обязательное поле' }]);
      expect(putSpy).not.toHaveBeenCalled();
      expect(redeploySpy).not.toHaveBeenCalled();
    });

    it('returns 502 PUBLISH_FAILED and does not attempt a redeploy when publishing itself fails', async () => {
      vi.spyOn(github, 'getFileContents').mockRejectedValue(new Error('no draft schema'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const redeploySpy = vi.spyOn(frostdeployClient, 'triggerRedeploy');

      const res = await app.request('/faq/publish', {
        method: 'POST',
        headers: { cookie: sessionCookie(db, 'client1') },
      });

      expect(res.status).toBe(502);
      const body = (await res.json()) as { success: boolean; error: { code: string } };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('PUBLISH_FAILED');
      expect(redeploySpy).not.toHaveBeenCalled();
    });

    // The one plain-Error message publishCollection raises that IS meant for the
    // client — it says nothing about GitHub, so it is matched explicitly rather
    // than by letting every message through.
    it('still reports «нет несохранённых изменений» as a 400 the client can act on', async () => {
      vi.spyOn(github, 'getFileContents').mockResolvedValue({
        content: JSON.stringify(SCHEMA_DOC),
        sha: 'schema-sha',
      });

      const res = await app.request('/faq/publish', {
        method: 'POST',
        headers: { cookie: sessionCookie(db, 'client1') },
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe('NOTHING_TO_PUBLISH');
      expect(body.error.message).toContain('Нет несохранённых изменений');
    });

    it('returns 400 IMAGE_MISSING (not a generic BAD_REQUEST) when publishCollection reports a missing upload', async () => {
      vi.spyOn(contentService, 'publishCollection').mockRejectedValue(
        new contentService.ImageMissingError(),
      );
      const redeploySpy = vi.spyOn(frostdeployClient, 'triggerRedeploy');

      const res = await app.request('/faq/publish', {
        method: 'POST',
        headers: { cookie: sessionCookie(db, 'client1') },
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as {
        success: boolean;
        error: { code: string; message: string };
      };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('IMAGE_MISSING');
      expect(body.error.message).toBe('Изображение не найдено — загрузите заново');
      expect(redeploySpy).not.toHaveBeenCalled();
    });

    // M1 (deep-hunt): same mapping as PUT /:collection above.
    it('returns 422 INVALID_CONTRACT when publishCollection reports an unsafe schema pattern', async () => {
      vi.spyOn(contentService, 'publishCollection').mockRejectedValue(
        new contentService.InvalidContractError('Небезопасный шаблон в контракте'),
      );
      const redeploySpy = vi.spyOn(frostdeployClient, 'triggerRedeploy');

      const res = await app.request('/faq/publish', {
        method: 'POST',
        headers: { cookie: sessionCookie(db, 'client1') },
      });

      expect(res.status).toBe(422);
      const body = (await res.json()) as {
        success: boolean;
        error: { code: string; message: string };
      };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('INVALID_CONTRACT');
      expect(body.error.message).toBe('Небезопасный шаблон в контракте');
      expect(redeploySpy).not.toHaveBeenCalled();
    });
  });
});
