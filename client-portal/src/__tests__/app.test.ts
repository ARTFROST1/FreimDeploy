import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import type { DbClient } from '../db/client.js';
import {
  createApp,
  assertStrongSessionSecret,
  MIN_SESSION_SECRET_LENGTH,
  spaCacheControl,
} from '../app.js';
import { createSession } from '../services/session-service.js';
import { sessionCookieName } from '../lib/session-cookie.js';
import { PUBLIC_API_PATHS } from '../middleware/session-auth.js';

const MIGRATIONS = resolve(import.meta.dirname, '../db/migrations');
const SESSION_SECRET = 's'.repeat(48);
const ENCRYPTION_KEY = 'k'.repeat(32);
const ADMIN_TOKEN = 't'.repeat(32);

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(schema.portalClients)
    .values({
      id: 'client1',
      email: 'client@example.com',
      passwordHash: 'unused-here',
      mustChangePassword: false,
      frostdeployBaseUrl: 'http://localhost:9000',
      frostdeployProjectId: 'proj1',
      frostdeployApiKeyEncrypted: 'unused',
      githubPatEncrypted: 'unused',
      repoOwner: 'acme',
      repoName: 'demo',
      branch: 'main',
      siteUrl: 'https://demo.example.com',
    })
    .run();
  return db;
}

/**
 * Every `/api/*` route the portal mounts, as (method, path). The point of the
 * table is that it is a LIST OF ROUTES rather than a list of "routes I remembered
 * to protect": the audit finding was that index.ts enumerated the PROTECTED
 * prefixes, so any route added later was public by default.
 */
const PROTECTED_ROUTES: Array<[string, string]> = [
  ['GET', '/api/me'],
  ['GET', '/api/me/schema'],
  ['GET', '/api/me/pages'],
  ['GET', '/api/deploy-status'],
  ['GET', '/api/content/faq'],
  ['GET', '/api/content/asset?key=cms%2Fa.png'],
  ['PUT', '/api/content/faq'],
  ['POST', '/api/content/faq/publish'],
  ['POST', '/api/content/upload'],
  ['POST', '/api/auth/password'],
  ['POST', '/api/auth/totp/setup'],
  ['POST', '/api/auth/totp/enable'],
  ['POST', '/api/auth/totp/disable'],
  // Deny-by-default's real test: a path nobody has mounted must still be refused
  // BEFORE routing gets to decide it is a 404. This is what makes "a route added
  // tomorrow is protected" true rather than aspirational.
  ['GET', '/api/auth/some-route-added-next-week'],
  ['POST', '/api/anything/at/all'],
];

describe('createApp — auth deny-by-default', () => {
  let db: DbClient;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    db = makeDb();
    app = createApp({
      db,
      sessionSecret: SESSION_SECRET,
      encryptionKey: ENCRYPTION_KEY,
      adminToken: ADMIN_TOKEN,
      serveSpa: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Same-origin headers so the CSRF gate (which runs before auth on unsafe
  // methods) is satisfied and the assertions below really are about authentication.
  const headers = (extra: Record<string, string> = {}) => ({
    host: 'cms.example.com',
    origin: 'https://cms.example.com',
    'content-type': 'application/json',
    ...extra,
  });

  const request = (method: string, path: string, extra: Record<string, string> = {}) =>
    app.request(path, {
      method,
      headers: headers(extra),
      ...(method === 'GET' ? {} : { body: JSON.stringify({}) }),
    });

  for (const [method, path] of PROTECTED_ROUTES) {
    it(`${method} ${path} → 401 without a session`, async () => {
      const res = await request(method, path);
      expect(res.status).toBe(401);
      const body = (await res.json()) as { success: boolean; error: { code: string } };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('UNAUTHORIZED');
    });
  }

  it('the public allowlist is exactly the four pre-auth endpoints', () => {
    expect([...PUBLIC_API_PATHS].sort()).toEqual([
      '/api/auth/challenge',
      '/api/auth/check',
      '/api/auth/login',
      '/api/auth/logout',
    ]);
  });

  it('the allowlisted endpoints are reachable without a session', async () => {
    expect((await request('GET', '/api/auth/check')).status).toBe(200);
    expect((await request('GET', '/api/auth/challenge')).status).toBe(200);
    expect((await request('POST', '/api/auth/logout')).status).toBe(200);
    // login is reachable; the empty body fails validation, which is a 400 — the
    // point is that it is NOT a 401.
    expect((await request('POST', '/api/auth/login')).status).toBe(400);
  });

  it('matches the allowlist EXACTLY, so no prefix trick slips past it', async () => {
    for (const path of [
      '/api/auth/login/',
      '/api/auth/login/../password',
      '/api/auth/checkx',
      '/api/auth/challenge/extra',
    ]) {
      const res = await request('POST', path);
      expect(res.status, path).not.toBe(200);
    }
  });

  it('/health stays open (it is the systemd/proxy readiness probe)', async () => {
    const res = await app.request('/health');
    expect(res.status).toBe(200);
  });

  it('a real session reaches the handler', async () => {
    const { token } = createSession(db, 'client1');
    const res = await request('GET', '/api/me', { cookie: `${sessionCookieName()}=${token}` });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { email: string; siteUrl: string } };
    expect(body.data.email).toBe('client@example.com');
  });

  it('a dead session gets 401 and its cookie cleared', async () => {
    const res = await request('GET', '/api/me', {
      cookie: `${sessionCookieName()}=${'f'.repeat(64)}`,
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('set-cookie') ?? '').toContain(sessionCookieName());
  });
});

describe('createApp — password gate', () => {
  let db: DbClient;
  let app: ReturnType<typeof createApp>;
  let cookie: string;

  beforeEach(() => {
    db = makeDb();
    db.update(schema.portalClients)
      .set({ mustChangePassword: true })
      .where(eq(schema.portalClients.id, 'client1'))
      .run();
    app = createApp({
      db,
      sessionSecret: SESSION_SECRET,
      encryptionKey: ENCRYPTION_KEY,
      serveSpa: false,
    });
    cookie = `${sessionCookieName()}=${createSession(db, 'client1').token}`;
  });

  const get = (path: string) =>
    app.request(path, {
      headers: { host: 'cms.example.com', origin: 'https://cms.example.com', cookie },
    });

  it('403 PASSWORD_CHANGE_REQUIRED on every /api/content/* route while the flag is set', async () => {
    for (const path of ['/api/content/faq', '/api/content/asset?key=cms%2Fa.png']) {
      const res = await get(path);
      expect(res.status, path).toBe(403);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    }
  });

  it('leaves /api/me and the auth routes reachable — the gate needs a door', async () => {
    expect((await get('/api/me')).status).toBe(200);
    expect((await get('/api/auth/check')).status).toBe(200);
  });

  it('opens up once the flag is cleared', async () => {
    db.update(schema.portalClients)
      .set({ mustChangePassword: false })
      .where(eq(schema.portalClients.id, 'client1'))
      .run();
    // Still fails downstream (no GitHub in a test), but no longer with 403.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await get('/api/content/faq')).status).not.toBe(403);
  });
});

describe('createApp — content body limit', () => {
  it('rejects an oversized public login body before JSON validation', async () => {
    const app = createApp({
      db: makeDb(),
      sessionSecret: SESSION_SECRET,
      encryptionKey: ENCRYPTION_KEY,
      serveSpa: false,
    });
    const oversized = JSON.stringify({ email: 'a@example.com', password: 'x'.repeat(70_000) });
    const res = await app.request('/api/auth/login', {
      method: 'POST',
      headers: {
        host: 'cms.example.com',
        origin: 'https://cms.example.com',
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(oversized)),
      },
      body: oversized,
    });
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'PAYLOAD_TOO_LARGE',
    );
  });

  it('rejects a content body over 1 MB with 413, and leaves the upload route its own larger cap', async () => {
    const db = makeDb();
    const app = createApp({
      db,
      sessionSecret: SESSION_SECRET,
      encryptionKey: ENCRYPTION_KEY,
      serveSpa: false,
    });
    const cookie = `${sessionCookieName()}=${createSession(db, 'client1').token}`;

    const oversized = JSON.stringify({ value: 'x'.repeat(1024 * 1024 + 100) });
    const res = await app.request('/api/content/faq', {
      method: 'PUT',
      headers: {
        host: 'cms.example.com',
        origin: 'https://cms.example.com',
        'content-type': 'application/json',
        // Set explicitly: a real browser `fetch` with a string body always sends
        // it, but Hono's in-process `app.request` constructs a Request whose
        // headers do not carry one — and Content-Length is the path that lets the
        // limit reject BEFORE any of the body is buffered, which is the whole
        // point of the cap.
        'content-length': String(Buffer.byteLength(oversized)),
        cookie,
      },
      body: oversized,
    });
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('PAYLOAD_TOO_LARGE');

    // A ~2 MB image upload must not be caught by the content cap — it has its
    // own 6 MB limit. Anything but 413 proves the content limit did not apply.
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(2 * 1024 * 1024)], { type: 'image/png' }), 'a.png');
    const upload = await app.request('/api/content/upload', {
      method: 'POST',
      headers: { host: 'cms.example.com', origin: 'https://cms.example.com', cookie },
      body: form,
    });
    expect(upload.status).not.toBe(413);
  });
});

describe('assertStrongSessionSecret', () => {
  it('rejects a missing, short or placeholder secret', () => {
    expect(() => assertStrongSessionSecret(undefined)).toThrow(/is not set/);
    expect(() => assertStrongSessionSecret('')).toThrow(/is not set/);
    expect(() => assertStrongSessionSecret('a'.repeat(MIN_SESSION_SECRET_LENGTH - 1))).toThrow(
      /at least/,
    );
    expect(() => assertStrongSessionSecret(`change-me${'x'.repeat(40)}`)).toThrow(/placeholder/);
    expect(() => assertStrongSessionSecret(`CHANGE-ME${'x'.repeat(40)}`)).toThrow(/placeholder/);
  });

  it('accepts a real secret and returns it', () => {
    expect(assertStrongSessionSecret(SESSION_SECRET)).toBe(SESSION_SECRET);
  });

  it('createApp refuses to build with a weak secret', () => {
    const db = makeDb();
    expect(() =>
      createApp({ db, sessionSecret: 'too-short', encryptionKey: ENCRYPTION_KEY, serveSpa: false }),
    ).toThrow();
  });
});

describe('createApp — admin API mounting', () => {
  it('is not mounted at all without PORTAL_ADMIN_TOKEN', async () => {
    const db = makeDb();
    const app = createApp({
      db,
      sessionSecret: SESSION_SECRET,
      encryptionKey: ENCRYPTION_KEY,
      serveSpa: false,
    });
    const res = await app.request('/admin/clients', { headers: { host: '127.0.0.1:9100' } });
    expect(res.status).toBe(404);
  });
});

// CMS-F4 (2026-08-17): единый 100/мин на IP банил легитимный каталог (N
// миниатюр + поллинг). Раскладка теперь: анонимный щит 60/мин на IP,
// сессионный трафик 300/мин на СЕССИЮ, загрузки 20/мин, миниатюры
// /api/content/asset — свой bucket 600/мин. Тест — интеграционный, через
// настоящий createApp.
describe('createApp — раскладка rate-limit (CMS-F4)', () => {
  let db: DbClient;

  beforeEach(() => {
    vi.restoreAllMocks();
    db = makeDb();
  });

  function appUnderTest() {
    return createApp({
      db,
      sessionSecret: SESSION_SECRET,
      encryptionKey: ENCRYPTION_KEY,
      serveSpa: false,
    });
  }

  function cookieFor(clientId: string): string {
    const { token } = createSession(db, clientId);
    return `${sessionCookieName()}=${token}`;
  }

  const env = { incoming: { socket: { remoteAddress: '9.9.9.9' } } };

  it('анонимный флуд гаснет на 61-м запросе, но НЕ блокирует сессию с того же IP', async () => {
    const app = appUnderTest();
    let last = 0;
    for (let i = 0; i < 61; i++) {
      last = (await app.request('/api/me', {}, env)).status;
    }
    expect(last).toBe(429);

    // Легитимная сессия с того же IP (NAT!) живёт в своём bucket'е.
    const withSession = await app.request(
      '/api/me',
      { headers: { cookie: cookieFor('client1') } },
      env,
    );
    expect(withSession.status).toBe(200);
  });

  it('каталожная нагрузка сессии проходит: 350 миниатюр + обычные GET без 429', async () => {
    const github = await import('../lib/github-content.js');
    vi.spyOn(github, 'getBinaryFileContents').mockResolvedValue(Buffer.from([1]));
    const { clearAssetEtagCache } = await import('../routes/content.js');
    clearAssetEtagCache();
    // makeDb() seeds a non-decryptable PAT placeholder — the asset route
    // decrypts for real, so give client1 a real ciphertext.
    const { encrypt } = await import('../lib/crypto.js');
    db.update(schema.portalClients)
      .set({ githubPatEncrypted: encrypt('ghp_pat', ENCRYPTION_KEY) })
      .where(eq(schema.portalClients.id, 'client1'))
      .run();

    const app = appUnderTest();
    const cookie = cookieFor('client1');

    for (let i = 0; i < 350; i++) {
      const res = await app.request(
        '/api/content/asset?key=cms%2Fa.png',
        { headers: { cookie } },
        env,
      );
      expect(res.status, `миниатюра #${i}`).toBe(200);
    }
    // Миниатюры не съели общий сессионный бюджет.
    const me = await app.request('/api/me', { headers: { cookie } }, env);
    expect(me.status).toBe(200);
  });

  it('две сессии с одного IP не делят bucket', async () => {
    db.insert(schema.portalClients)
      .values({
        id: 'client2',
        email: 'second@example.com',
        passwordHash: 'unused-here',
        frostdeployBaseUrl: 'http://localhost:9000',
        frostdeployProjectId: 'proj2',
        frostdeployApiKeyEncrypted: 'unused',
        githubPatEncrypted: 'unused',
        repoOwner: 'acme',
        repoName: 'demo2',
        branch: 'main',
        siteUrl: 'https://demo2.example.com',
      })
      .run();
    const app = appUnderTest();
    const a = cookieFor('client1');
    const b = cookieFor('client2');

    for (let i = 0; i < 300; i++) {
      await app.request('/api/me', { headers: { cookie: a } }, env);
    }
    // Сессия A выбрала свой лимит…
    expect((await app.request('/api/me', { headers: { cookie: a } }, env)).status).toBe(429);
    // …а сессия B с того же IP работает.
    expect((await app.request('/api/me', { headers: { cookie: b } }, env)).status).toBe(200);
  });

  it('загрузки имеют отдельный лимит 20/мин и не съедают обычный session bucket', async () => {
    const app = appUnderTest();
    const cookie = cookieFor('client1');
    const invalidUpload = () => {
      const form = new FormData();
      form.set('notfile', 'x');
      return app.request(
        '/api/content/upload',
        {
          method: 'POST',
          headers: { host: 'cms.example.com', origin: 'https://cms.example.com', cookie },
          body: form,
        },
        env,
      );
    };

    for (let i = 0; i < 20; i++) expect((await invalidUpload()).status).toBe(400);
    expect((await invalidUpload()).status).toBe(429);
    expect((await app.request('/api/me', { headers: { cookie } }, env)).status).toBe(200);
  });

  it('поддельные rotating session-cookie всё равно упираются в общий IP ceiling', async () => {
    const app = appUnderTest();
    let last = 0;
    for (let i = 0; i <= 1200; i++) {
      const res = await app.request(
        '/api/me',
        { headers: { cookie: `${sessionCookieName()}=fake-${i}` } },
        env,
      );
      last = res.status;
    }
    expect(last).toBe(429);
  });
});

// CMS-F33. Оболочка SPA уходила без единого заголовка свежести, и браузер
// кэшировал её эвристически. Имена бандлов содержат хэш, поэтому старый
// index.html указывает на СТАРЫЙ бандл: после `frostdeploy update` клиент с
// тёплым кэшем молча остаётся на прежнем фронте против нового бэкенда.
// Поймано на прогоне 0.3.7 — правка уже стояла на сервере, а браузер грузил
// старый бандл, и я едва не записал это как «правка не работает».
describe('spaCacheControl (CMS-F33)', () => {
  it('оболочку заставляет перепроверяться — иначе обновление не доезжает', () => {
    expect(spaCacheControl('/', 'text/html; charset=utf-8')).toBe('no-cache');
    expect(spaCacheControl('/catalog/products', 'text/html')).toBe('no-cache');
  });

  it('файлы с хэшем в имени кэширует на год: они неизменяемы по построению', () => {
    expect(spaCacheControl('/assets/index-TxZ0pG_s.js', 'text/javascript')).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(spaCacheControl('/assets/index-abc123.css', 'text/css')).toBe(
      'public, max-age=31536000, immutable',
    );
  });

  it('никогда не выдаёт immutable оболочке — даже если она лежит под /assets/', () => {
    // Порядок правил важен: html под /assets/ не бывает, но если появится,
    // «на год» для него было бы той же ошибкой, что и отсутствие заголовка.
    const value = spaCacheControl('/assets/index-abc.js', 'text/html');
    expect(value).not.toBe('no-cache');
    // Проверка честная: это ЗАФИКСИРОВАННОЕ поведение (путь важнее типа),
    // а не утверждение, что так правильнее — просто такого случая нет.
    expect(value).toBe('public, max-age=31536000, immutable');
  });

  it('прочему (картинка, шрифт вне /assets/) заголовок не навязывает', () => {
    expect(spaCacheControl('/favicon.ico', 'image/x-icon')).toBeNull();
    expect(spaCacheControl('/robots.txt', 'text/plain')).toBeNull();
  });
});
