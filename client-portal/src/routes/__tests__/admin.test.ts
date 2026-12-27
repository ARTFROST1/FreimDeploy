import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';
import { createAdminRouter } from '../admin.js';
import {
  createAdminAuthMiddleware,
  isLoopbackAddress,
  isLoopbackHost,
} from '../../middleware/admin-auth.js';
import {
  provisionClient,
  DuplicateEmailError,
  resetClientPassword,
} from '../../services/provision-service.js';
import { WeakPasswordError } from '../../lib/password-policy.js';
import { createSession, listSessions } from '../../services/session-service.js';
import { verifyPassword, decrypt } from '../../lib/crypto.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../db/migrations');
const ADMIN_TOKEN = 't'.repeat(32);
const ENCRYPTION_KEY = 'k'.repeat(32);

type Env = { Bindings: { incoming: { socket: { remoteAddress: string } } } };

function makeDb() {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function makeApp(db: DbClient) {
  const app = new Hono<Env & { Variables: { db: DbClient } }>();
  app.use('/*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('/admin/*', createAdminAuthMiddleware(ADMIN_TOKEN));
  app.route('/admin', createAdminRouter(ENCRYPTION_KEY));
  return app;
}

function envFor(remoteAddress: string) {
  return { incoming: { socket: { remoteAddress } } };
}

const validBody = {
  email: 'client@example.com',
  password: 'Sn0wy-Larch-Vault-71',
  frostdeployBaseUrl: 'https://panel.example.com',
  frostdeployProjectId: 'proj1',
  frostdeployApiKey: 'portal-key-xyz',
  githubPat: 'github_pat_xxx',
  repoOwner: 'acme',
  repoName: 'demo',
  branch: 'main',
  siteUrl: 'https://demo.example.com/some/path',
};

describe('isLoopbackAddress (pure)', () => {
  it('accepts 127.0.0.1, ::1 and ::ffff:127.0.0.1', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
  });

  it('rejects any other address, including undefined', () => {
    expect(isLoopbackAddress('9.9.9.9')).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
  });
});

describe('isLoopbackHost (pure)', () => {
  it('accepts 127.0.0.1, localhost and [::1] Host headers, with or without a port', () => {
    expect(isLoopbackHost('127.0.0.1:9100')).toBe(true);
    expect(isLoopbackHost('localhost:9100')).toBe(true);
    expect(isLoopbackHost('[::1]:9100')).toBe(true);
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
  });

  it('rejects a public hostname and undefined/empty', () => {
    expect(isLoopbackHost('cms.example.com')).toBe(false);
    expect(isLoopbackHost(undefined)).toBe(false);
    expect(isLoopbackHost('')).toBe(false);
  });
});

/**
 * Ответ GitHub Contents API на «файл есть». Провижн (§5.3б) делает ровно один
 * такой GET перед записью клиента — без заглушки каждый тест выдачи доступа
 * ходил бы в сеть.
 */
const schemaFoundResponse = () =>
  new Response(
    JSON.stringify({
      content: Buffer.from('{"collections":{}}', 'utf-8').toString('base64'),
      encoding: 'base64',
      sha: 'sha-schema',
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );

describe('admin router', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;
  let fetchCalls: string[];

  beforeEach(() => {
    db = makeDb();
    app = makeApp(db);
    fetchCalls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      fetchCalls.push(String(input));
      return schemaFoundResponse();
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Default Host mirrors the panel's real call (http://127.0.0.1:9100/...);
  // callers that need to simulate a Caddy-proxied public request override it.
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    app.request(
      '/admin/clients',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', host: '127.0.0.1:9100', ...headers },
        body: JSON.stringify(body),
      },
      envFor('127.0.0.1'),
    );

  it('rejects a request with no Authorization header with 401', async () => {
    const res = await post(validBody);
    expect(res.status).toBe(401);
  });

  it('rejects a request with a wrong bearer token with 401', async () => {
    const res = await post(validBody, { authorization: 'Bearer wrong-token' });
    expect(res.status).toBe(401);
  });

  it('rejects a non-loopback remote address with 403, even with a valid token', async () => {
    const res = await app.request(
      '/admin/clients',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          host: '127.0.0.1:9100',
          authorization: `Bearer ${ADMIN_TOKEN}`,
        },
        body: JSON.stringify(validBody),
      },
      envFor('9.9.9.9'),
    );
    expect(res.status).toBe(403);
  });

  it('rejects a Caddy-proxied public request (loopback peer, public Host) with 403, even with a valid token', async () => {
    // Simulates production: Caddy reverse-proxies cms.<domain> -> 127.0.0.1:9100,
    // so the TCP peer IS loopback (Caddy itself) even though the caller is an
    // external attacker — only the Host check catches this.
    const res = await post(validBody, {
      host: 'cms.example.com',
      authorization: `Bearer ${ADMIN_TOKEN}`,
    });
    expect(res.status).toBe(403);
  });

  it('accepts a panel-style request (loopback peer + Host: 127.0.0.1:9100), reaching the token check', async () => {
    const res = await post(validBody); // default Host from post(), no Authorization header
    expect(res.status).toBe(401); // proves it passed both loopback checks and reached auth, not blocked by Host
  });

  it('provisions a client on valid token + body -> 201, row verifiable via verifyPassword/decrypt', async () => {
    const res = await post(validBody, { authorization: `Bearer ${ADMIN_TOKEN}` });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { success: boolean; data: { id: string; email: string } };
    expect(body.success).toBe(true);
    expect(body.data.email).toBe(validBody.email);

    const stored = db
      .select()
      .from(schema.portalClients)
      .all()
      .find((c) => c.id === body.data.id)!;
    expect(stored).toBeDefined();
    expect(await verifyPassword(validBody.password, stored.passwordHash)).toBe(true);
    expect(decrypt(stored.githubPatEncrypted, ENCRYPTION_KEY)).toBe(validBody.githubPat);
    expect(decrypt(stored.frostdeployApiKeyEncrypted, ENCRYPTION_KEY)).toBe(
      validBody.frostdeployApiKey,
    );
    expect(stored.siteUrl).toBe('https://demo.example.com'); // normalized to origin
  });

  // CMS-F1 (Les-Mubles, 2026-08-17): монорепо-сайт живёт в подкаталоге репо.
  // Панель передаёт contentRoot (rootDir web-сервиса); провижн обязан его
  // нормализовать и сохранить, а мусор (traversal, %-escape) — отвергнуть
  // читаемой 400, не 500.
  it('stores a normalized contentRoot and rejects traversal with 400', async () => {
    const res = await post(
      { ...validBody, contentRoot: '/website/' },
      { authorization: `Bearer ${ADMIN_TOKEN}` },
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { data: { id: string } };
    const stored = db
      .select()
      .from(schema.portalClients)
      .all()
      .find((c) => c.id === body.data.id)!;
    expect(stored.contentRoot).toBe('website');

    for (const bad of ['../evil', 'a/../b', 'src/%2e%2e/x', 'a\\b']) {
      const badRes = await post(
        { ...validBody, email: `x-${Math.random()}@e.com`, contentRoot: bad },
        { authorization: `Bearer ${ADMIN_TOKEN}` },
      );
      expect(badRes.status, bad).toBe(400);
      const badBody = (await badRes.json()) as { error: { code: string } };
      expect(badBody.error.code, bad).toBe('INVALID_CONTENT_ROOT');
    }
  });

  it('rejects a duplicate email with 409 CONFLICT', async () => {
    const first = await post(validBody, { authorization: `Bearer ${ADMIN_TOKEN}` });
    expect(first.status).toBe(201);

    const second = await post(validBody, { authorization: `Bearer ${ADMIN_TOKEN}` });
    expect(second.status).toBe(409);
    const body = (await second.json()) as { success: boolean; error: { code: string } };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('CONFLICT');
  });

  it('rejects an invalid body (missing email) with 400', async () => {
    const { email: _email, ...withoutEmail } = validBody;
    const res = await post(withoutEmail, { authorization: `Bearer ${ADMIN_TOKEN}` });
    expect(res.status).toBe(400);
  });

  // Generic authed request helper for the list/password/delete endpoints
  // below, which (unlike post()) need arbitrary methods and :id paths.
  const authed = { authorization: `Bearer ${ADMIN_TOKEN}` };
  const request = (method: string, path: string, body?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json', host: '127.0.0.1:9100', ...authed },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      envFor('127.0.0.1'),
    );

  /**
   * §5.3(б): выдача доступа не проверяла НИЧЕГО о сайте. Клиент сайта без
   * `content.schema.json` (или с чужим подкаталогом) провижнился «успешно»,
   * получал пароль в мессенджере — и упирался в ошибку на первом же экране
   * редактора. PAT в руках уже здесь, проверка — один GET.
   */
  describe('провижн проверяет content.schema.json', () => {
    it('спрашивает схему по пути с учётом contentRoot — до записи клиента', async () => {
      const res = await post(
        { ...validBody, contentRoot: 'website' },
        { authorization: `Bearer ${ADMIN_TOKEN}` },
      );
      expect(res.status).toBe(201);
      expect(fetchCalls[0]).toContain('/repos/acme/demo/contents/website/content.schema.json');
    });

    it('404 на схеме — читаемая 400 и НИ ОДНОГО клиента в базе', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('nope', { status: 404 }));

      const res = await post(validBody, { authorization: `Bearer ${ADMIN_TOKEN}` });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe('CONTENT_SCHEMA_MISSING');
      expect(body.error.message).toContain('content.schema.json');
      expect(db.select().from(schema.portalClients).all()).toHaveLength(0);
    });

    it('недоступный GitHub (500) выдачу НЕ блокирует — это не приговор сайту', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('boom', { status: 500 }));

      const res = await post(validBody, { authorization: `Bearer ${ADMIN_TOKEN}` });

      expect(res.status).toBe(201);
      expect(db.select().from(schema.portalClients).all()).toHaveLength(1);
    });
  });

  describe('GET /admin/clients', () => {
    it('returns an empty array when there are no clients', async () => {
      const res = await request('GET', '/admin/clients');
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; data: unknown[] };
      expect(body.success).toBe(true);
      expect(body.data).toEqual([]);
    });

    it('returns only the safe fields — no hashes or ciphertexts', async () => {
      const created = await provisionClient(db, ENCRYPTION_KEY, validBody);

      const res = await request('GET', '/admin/clients');
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        data: Array<Record<string, unknown>>;
      };
      expect(body.success).toBe(true);
      expect(body.data).toHaveLength(1);

      const row = body.data[0]!;
      expect(Object.keys(row).sort()).toEqual(
        // contentRoot — путь, не секрет: панель сравнивает его с rootDir
        // проекта и видит, что копия протухла (§5.3).
        ['createdAt', 'email', 'frostdeployProjectId', 'id', 'siteUrl', 'contentRoot'].sort(),
      );
      expect(row['id']).toBe(created.id);
      expect(row['email']).toBe(validBody.email);
      expect(row['frostdeployProjectId']).toBe(validBody.frostdeployProjectId);
      expect(row['siteUrl']).toBe('https://demo.example.com');
      expect(row['createdAt']).toBeTruthy();
    });
  });

  describe('PATCH /admin/clients/:id/password', () => {
    it('resets the password: old password stops verifying, new one does', async () => {
      const created = await provisionClient(db, ENCRYPTION_KEY, validBody);

      const res = await request('PATCH', `/admin/clients/${created.id}/password`, {
        password: 'Amber-Fjord-Quill-88',
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; data: { id: string } };
      expect(body.success).toBe(true);
      expect(body.data.id).toBe(created.id);

      const stored = db
        .select()
        .from(schema.portalClients)
        .all()
        .find((c) => c.id === created.id)!;
      expect(await verifyPassword(validBody.password, stored.passwordHash)).toBe(false);
      expect(await verifyPassword('Amber-Fjord-Quill-88', stored.passwordHash)).toBe(true);
    });

    it('rejects an invalid body (empty password) with 400', async () => {
      const created = await provisionClient(db, ENCRYPTION_KEY, validBody);
      const res = await request('PATCH', `/admin/clients/${created.id}/password`, {
        password: '',
      });
      expect(res.status).toBe(400);
    });

    it('rejects a password that is too short or obviously weak with 400', async () => {
      const created = await provisionClient(db, ENCRYPTION_KEY, validBody);
      for (const password of ['short', 'aaaaaaaaaaaaaa', 'qwerty123456789', 'my-password-1']) {
        const res = await request('PATCH', `/admin/clients/${created.id}/password`, { password });
        expect(res.status, password).toBe(400);
      }
    });

    // Audit H-9: a reset used to leave every live session working for the rest of
    // its 24h, which made "reset the password" useless as incident response.
    it('revokes every live session of that client, atomically with the new hash', async () => {
      const created = await provisionClient(db, ENCRYPTION_KEY, validBody);
      createSession(db, created.id);
      createSession(db, created.id);
      expect(listSessions(db, created.id)).toHaveLength(2);

      const res = await request('PATCH', `/admin/clients/${created.id}/password`, {
        password: 'Amber-Fjord-Quill-88',
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string; revokedSessions: number } };
      expect(body.data.revokedSessions).toBe(2);
      expect(listSessions(db, created.id)).toHaveLength(0);
    });

    it('re-raises mustChangePassword — the new password was chosen by the owner too', async () => {
      const created = await provisionClient(db, ENCRYPTION_KEY, validBody);
      // Simulate the client having already done their forced change.
      db.update(schema.portalClients)
        .set({ mustChangePassword: false })
        .where(eq(schema.portalClients.id, created.id))
        .run();

      await resetClientPassword(db, created.id, 'Amber-Fjord-Quill-88');
      const stored = db
        .select()
        .from(schema.portalClients)
        .all()
        .find((c) => c.id === created.id)!;
      expect(stored.mustChangePassword).toBe(true);
    });

    it('returns 404 for an unknown client id', async () => {
      const res = await request('PATCH', '/admin/clients/does-not-exist/password', {
        password: 'Quiet-Harbor-Moss-53',
      });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { success: boolean; error: { code: string } };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('NOT_FOUND');
    });
  });

  /**
   * Смена домена платформы переселяет платформенный адрес КАЖДОГО проекта, а
   * `siteUrl` — единственное место, где этот адрес хранится копией, а не
   * выводится. Без этого роута протухшую копию нельзя было починить иначе, чем
   * отозвать и выдать доступ заново: клиент получал новый пароль и новый
   * API-ключ из-за переезда, к которому не имел отношения.
   */
  describe('PATCH /admin/clients/:id/site-url', () => {
    it('обновляет siteUrl и нормализует его до origin', async () => {
      const created = await provisionClient(db, ENCRYPTION_KEY, validBody);

      const res = await request('PATCH', `/admin/clients/${created.id}/site-url`, {
        siteUrl: 'https://demo.creative-solution.ru/ignored/path?q=1',
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; data: { siteUrl: string } };
      expect(body.success).toBe(true);
      expect(body.data.siteUrl).toBe('https://demo.creative-solution.ru');

      const stored = db
        .select()
        .from(schema.portalClients)
        .all()
        .find((c) => c.id === created.id)!;
      expect(stored.siteUrl).toBe('https://demo.creative-solution.ru');
    });

    it('не трогает пароль и не выкидывает клиента из сессий', async () => {
      const created = await provisionClient(db, ENCRYPTION_KEY, validBody);
      createSession(db, created.id);

      await request('PATCH', `/admin/clients/${created.id}/site-url`, {
        siteUrl: 'https://demo.creative-solution.ru',
      });

      const stored = db
        .select()
        .from(schema.portalClients)
        .all()
        .find((c) => c.id === created.id)!;
      expect(stored.siteUrl).toBe('https://demo.creative-solution.ru'); // переезд состоялся
      expect(await verifyPassword(validBody.password, stored.passwordHash)).toBe(true);
      expect(listSessions(db, created.id)).toHaveLength(1);
    });

    it('404 на несуществующем клиенте', async () => {
      const res = await request('PATCH', '/admin/clients/nope/site-url', {
        siteUrl: 'https://demo.creative-solution.ru',
      });
      expect(res.status).toBe(404);
    });

    it('400 на невалидном URL', async () => {
      const created = await provisionClient(db, ENCRYPTION_KEY, validBody);
      const res = await request('PATCH', `/admin/clients/${created.id}/site-url`, {
        siteUrl: 'not-a-url',
      });
      expect(res.status).toBe(400);
    });
  });
  /**
   * §5.3: `content_root` фиксировался на провижне навсегда. Смена rootDir
   * проекта после выдачи доступа уводила ВСЕ пути GitHub мимо (инвариант 4
   * карты portal.md) — клиент видел 404 на схеме и ничего больше, а починка
   * была только через отзыв и повторную выдачу доступа.
   */
  describe('PATCH /admin/clients/:id/content-root', () => {
    it('переселяет клиента в другой подкаталог', async () => {
      const created = await provisionClient(db, ENCRYPTION_KEY, {
        ...validBody,
        contentRoot: 'website',
      });

      const res = await request('PATCH', `/admin/clients/${created.id}/content-root`, {
        contentRoot: 'apps/site',
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; data: { contentRoot: string | null } };
      expect(body.data.contentRoot).toBe('apps/site');

      const stored = db
        .select()
        .from(schema.portalClients)
        .all()
        .find((c) => c.id === created.id)!;
      expect(stored.contentRoot).toBe('apps/site');
    });

    it('null возвращает сайт в корень репозитория', async () => {
      const created = await provisionClient(db, ENCRYPTION_KEY, {
        ...validBody,
        contentRoot: 'website',
      });

      const res = await request('PATCH', `/admin/clients/${created.id}/content-root`, {
        contentRoot: null,
      });
      expect(res.status).toBe(200);
      const stored = db
        .select()
        .from(schema.portalClients)
        .all()
        .find((c) => c.id === created.id)!;
      expect(stored.contentRoot).toBeNull();
    });

    it('не трогает пароль и живые сессии — переезд каталога не инцидент', async () => {
      const created = await provisionClient(db, ENCRYPTION_KEY, validBody);
      createSession(db, created.id);

      await request('PATCH', `/admin/clients/${created.id}/content-root`, {
        contentRoot: 'website',
      });

      const stored = db
        .select()
        .from(schema.portalClients)
        .all()
        .find((c) => c.id === created.id)!;
      expect(stored.contentRoot).toBe('website');
      expect(await verifyPassword(validBody.password, stored.passwordHash)).toBe(true);
      expect(listSessions(db, created.id)).toHaveLength(1);
    });

    it('400 на traversal — та же normalizeContentRoot, что на провижне', async () => {
      const created = await provisionClient(db, ENCRYPTION_KEY, validBody);
      const res = await request('PATCH', `/admin/clients/${created.id}/content-root`, {
        contentRoot: '../../etc',
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('INVALID_CONTENT_ROOT');
    });

    it('404 на несуществующем клиенте', async () => {
      const res = await request('PATCH', '/admin/clients/nope/content-root', {
        contentRoot: 'website',
      });
      expect(res.status).toBe(404);
    });

    it('список клиентов отдаёт contentRoot — панели есть с чем сравнивать', async () => {
      await provisionClient(db, ENCRYPTION_KEY, { ...validBody, contentRoot: 'website' });
      const res = await request('GET', '/admin/clients');
      const body = (await res.json()) as { data: Array<{ contentRoot: string | null }> };
      expect(body.data[0]!.contentRoot).toBe('website');
    });
  });

  describe('DELETE /admin/clients/:id/sessions', () => {
    it('kicks the client off every device without touching their password', async () => {
      const created = await provisionClient(db, ENCRYPTION_KEY, validBody);
      createSession(db, created.id);
      createSession(db, created.id);

      const res = await request('DELETE', `/admin/clients/${created.id}/sessions`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { revokedSessions: number } };
      expect(body.data.revokedSessions).toBe(2);
      expect(listSessions(db, created.id)).toHaveLength(0);

      const stored = db
        .select()
        .from(schema.portalClients)
        .all()
        .find((c) => c.id === created.id)!;
      expect(await verifyPassword(validBody.password, stored.passwordHash)).toBe(true);
    });

    it('returns 404 for an unknown client id', async () => {
      const res = await request('DELETE', '/admin/clients/does-not-exist/sessions');
      expect(res.status).toBe(404);
    });
  });

  describe('DELETE /admin/clients/:id', () => {
    it('deletes the client and cascades to its portal_drafts', async () => {
      const created = await provisionClient(db, ENCRYPTION_KEY, validBody);
      db.insert(schema.portalDrafts)
        .values({ clientId: created.id, collection: 'posts', valueJson: '[]' })
        .run();

      const draftsBefore = db.select().from(schema.portalDrafts).all();
      expect(draftsBefore).toHaveLength(1);

      const res = await request('DELETE', `/admin/clients/${created.id}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; data: { deleted: boolean } };
      expect(body.success).toBe(true);
      expect(body.data.deleted).toBe(true);

      const clientsAfter = db
        .select()
        .from(schema.portalClients)
        .all()
        .find((c) => c.id === created.id);
      expect(clientsAfter).toBeUndefined();

      const draftsAfter = db.select().from(schema.portalDrafts).all();
      expect(draftsAfter).toHaveLength(0);
    });

    it('deleting a client cascades its drafts; a re-created client starts clean', async () => {
      // Repro for the e2e observation: "a draft survived client re-creation".
      // create client A via POST /admin/clients
      const createdRes = await post(validBody, { authorization: `Bearer ${ADMIN_TOKEN}` });
      expect(createdRes.status).toBe(201);
      const createdBody = (await createdRes.json()) as { success: boolean; data: { id: string } };
      const clientId = createdBody.data.id;

      // give client A a draft
      db.insert(schema.portalDrafts)
        .values({ clientId, collection: 'features', valueJson: '[]' })
        .run();
      expect(db.select().from(schema.portalDrafts).all()).toHaveLength(1);

      // DELETE client A -> 200
      const deleteRes = await request('DELETE', `/admin/clients/${clientId}`);
      expect(deleteRes.status).toBe(200);

      // re-create a client with the SAME email -> gets a fresh id
      const recreatedRes = await post(validBody, { authorization: `Bearer ${ADMIN_TOKEN}` });
      expect(recreatedRes.status).toBe(201);
      const recreatedBody = (await recreatedRes.json()) as {
        success: boolean;
        data: { id: string };
      };
      expect(recreatedBody.data.id).not.toBe(clientId);

      // the re-created client must start clean: no leftover drafts from client A
      const draftsAfterRecreate = db.select().from(schema.portalDrafts).all();
      expect(draftsAfterRecreate).toHaveLength(0);
    });

    it('returns 404 for an unknown client id', async () => {
      const res = await request('DELETE', '/admin/clients/does-not-exist');
      expect(res.status).toBe(404);
      const body = (await res.json()) as { success: boolean; error: { code: string } };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('NOT_FOUND');
    });
  });
});

describe('provisionClient (service, unit)', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  it('inserts a client row and returns id + email', async () => {
    const result = await provisionClient(db, ENCRYPTION_KEY, validBody);
    expect(result.email).toBe(validBody.email);
    expect(result.id).toBeTruthy();

    const stored = db
      .select()
      .from(schema.portalClients)
      .all()
      .find((c) => c.id === result.id)!;
    expect(await verifyPassword(validBody.password, stored.passwordHash)).toBe(true);
  });

  // CMS-F1: пустой/отсутствующий contentRoot — сайт в корне репо, в базе NULL
  // (не пустая строка: `client.contentRoot ? …` — единственная проверка на
  // границе GitHub-вызовов, '' и null обязаны вести себя одинаково).
  it('stores NULL contentRoot for an absent or blank value', async () => {
    const a = await provisionClient(db, ENCRYPTION_KEY, validBody);
    const b = await provisionClient(db, ENCRYPTION_KEY, {
      ...validBody,
      email: 'b@example.com',
      contentRoot: '   ',
    });
    const rows = db.select().from(schema.portalClients).all();
    expect(rows.find((c) => c.id === a.id)!.contentRoot).toBeNull();
    expect(rows.find((c) => c.id === b.id)!.contentRoot).toBeNull();
  });

  it('throws DuplicateEmailError on a repeated email', async () => {
    await provisionClient(db, ENCRYPTION_KEY, validBody);
    await expect(provisionClient(db, ENCRYPTION_KEY, validBody)).rejects.toThrow(
      DuplicateEmailError,
    );
  });

  // The service — not just the route schema — is the authority, because the CLI
  // (scripts/provision-client.ts) reaches provisionClient directly and never
  // sees a zod schema. This was the audit's «нет политики пароля вообще».
  it('rejects a weak password even when called directly (the CLI path)', async () => {
    await expect(
      provisionClient(db, ENCRYPTION_KEY, { ...validBody, password: 'short' }),
    ).rejects.toThrow(WeakPasswordError);
    await expect(
      provisionClient(db, ENCRYPTION_KEY, { ...validBody, password: 'my-password-123' }),
    ).rejects.toThrow(WeakPasswordError);
    expect(db.select().from(schema.portalClients).all()).toHaveLength(0);
  });

  it('marks a freshly provisioned client as having to change their password', async () => {
    const created = await provisionClient(db, ENCRYPTION_KEY, validBody);
    const stored = db
      .select()
      .from(schema.portalClients)
      .all()
      .find((c) => c.id === created.id)!;
    expect(stored.mustChangePassword).toBe(true);
  });
});
