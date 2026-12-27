import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';
import { encrypt } from '../../lib/crypto.js';
import { createSession } from '../../services/session-service.js';
import { sessionCookieName } from '../../lib/session-cookie.js';
import { createSessionAuthMiddleware } from '../../middleware/session-auth.js';
import * as github from '../../lib/github-content.js';
import { createAssetRouter, clearAssetEtagCache } from '../content.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../db/migrations');
const ENCRYPTION_KEY = 'k'.repeat(32);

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
  return db;
}

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient; clientId: string } }>();
  app.use('/*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('/*', createSessionAuthMiddleware());
  app.route('/', createAssetRouter(ENCRYPTION_KEY));
  return app;
}

/** A REAL session row for `clientId`, plus the cookie header that presents it.
 *  Sessions are stateful now (portal_sessions), so a test cannot mint a
 *  self-contained token any more — which is exactly the property the change
 *  bought: a token with no row behind it authenticates nothing. */
function sessionCookie(db: DbClient, clientId: string): string {
  const { token } = createSession(db, clientId);
  return `${sessionCookieName()}=${token}`;
}

describe('asset router', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;
  // Re-minted per test: the session is a DB row now, and every test gets a fresh
  // in-memory database.
  let auth: { cookie: string };

  beforeEach(() => {
    vi.restoreAllMocks();
    clearAssetEtagCache();
    db = makeDb();
    app = makeApp(db);
    auth = { cookie: sessionCookie(db, 'client1') };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('отдаёт байты картинки с типом, кэшем и ETag', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const spy = vi.spyOn(github, 'getBinaryFileContents').mockResolvedValue(png);

    const res = await app.request('/?key=cms%2Fa.png', { headers: auth });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe('private, max-age=300');
    expect(res.headers.get('etag')).toMatch(/^"[0-9a-f]{40}"$/);
    expect(Buffer.from(await res.arrayBuffer()).equals(png)).toBe(true);
    expect(spy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'src/assets/cms/a.png',
      'main',
      'ghp_pat',
      github.MAX_ASSET_BYTES,
    );
  });

  // CMS-F5: миниатюры каталога — самый массовый трафик портала (1 запрос на
  // товар). Ключи uuid-формы иммутабельны по построению (upload-service
  // генерирует randomUUID) — им длинный immutable-кэш; «человеческим» ключам
  // остаётся 300 с. Плюс серверная память ETag'ов: повторный запрос с
  // If-None-Match отвечает 304 БЕЗ скачивания файла из GitHub (раньше 304
  // стоил полного GET до 10 МБ).
  it('uuid-ключ получает immutable-кэш, человеческий — прежние 300 секунд', async () => {
    vi.spyOn(github, 'getBinaryFileContents').mockResolvedValue(Buffer.from([1]));

    const uuid = await app.request('/?key=cms%2F0f8b3c42-9d1e-4a7b-8c2d-5e6f7a8b9c0d.png', {
      headers: auth,
    });
    expect(uuid.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');

    const named = await app.request('/?key=cms%2Fhero-sofa.png', { headers: auth });
    expect(named.headers.get('cache-control')).toBe('private, max-age=300');
  });

  it('повторный If-None-Match отвечает 304 из серверной памяти ETag, не скачивая файл', async () => {
    const spy = vi.spyOn(github, 'getBinaryFileContents').mockResolvedValue(Buffer.from([1, 2]));

    const first = await app.request('/?key=cms%2Fa.png', { headers: auth });
    const etag = first.headers.get('etag')!;
    expect(spy).toHaveBeenCalledTimes(1);

    const second = await app.request('/?key=cms%2Fa.png', {
      headers: { ...auth, 'If-None-Match': etag },
    });
    expect(second.status).toBe(304);
    expect(second.headers.get('etag')).toBe(etag);
    expect(spy).toHaveBeenCalledTimes(1); // GitHub не трогали
  });

  it('чужой If-None-Match не получает 304 из памяти — файл перечитывается', async () => {
    const spy = vi.spyOn(github, 'getBinaryFileContents').mockResolvedValue(Buffer.from([1, 2]));

    await app.request('/?key=cms%2Fa.png', { headers: auth });
    const stale = await app.request('/?key=cms%2Fa.png', {
      headers: { ...auth, 'If-None-Match': '"deadbeef"' },
    });
    expect(stale.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  // CMS-F1 (Les-Mubles, 2026-08-17): для монорепо-клиента src/assets живёт в
  // подкаталоге сайта — превью обязано читать <contentRoot>/src/assets/<key>.
  it('префиксует contentRoot клиента при чтении картинки из монорепы', async () => {
    db.update(schema.portalClients)
      .set({ contentRoot: 'website' })
      .where(eq(schema.portalClients.id, 'client1'))
      .run();
    const spy = vi
      .spyOn(github, 'getBinaryFileContents')
      .mockResolvedValue(Buffer.from([0x89, 0x50]));

    const res = await app.request('/?key=cms%2Fa.png', { headers: auth });

    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledWith(
      'acme',
      'demo',
      'website/src/assets/cms/a.png',
      'main',
      'ghp_pat',
      github.MAX_ASSET_BYTES,
    );
  });

  it('повторный запрос с If-None-Match отдаёт 304 без тела', async () => {
    vi.spyOn(github, 'getBinaryFileContents').mockResolvedValue(Buffer.from([1, 2, 3]));
    const first = await app.request('/?key=cms%2Fa.png', { headers: auth });
    const etag = first.headers.get('etag')!;

    const res = await app.request('/?key=cms%2Fa.png', {
      headers: { ...auth, 'If-None-Match': etag },
    });

    expect(res.status).toBe(304);
    expect(res.headers.get('cache-control')).toBe('private, max-age=300');
    expect(await res.text()).toBe('');
  });

  it('отклоняет ключ вне src/assets, с обходом каталога и с чужим расширением', async () => {
    const spy = vi.spyOn(github, 'getBinaryFileContents');
    for (const key of ['../.env', '/images/cms/a.png', 'cms/../../.env', 'cms/a.exe', '']) {
      const res = await app.request(`/?key=${encodeURIComponent(key)}`, { headers: auth });
      expect(res.status, key).toBe(400);
      expect((await res.json()).error.code).toBe('BAD_REQUEST');
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('несуществующий файл → 404, а не 500', async () => {
    vi.spyOn(github, 'getBinaryFileContents').mockRejectedValue(
      new github.GithubNotFoundError('нет файла'),
    );
    const res = await app.request('/?key=cms%2Fnope.png', { headers: auth });
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('NOT_FOUND');
  });

  it('сбой GitHub, отличный от 404 (протухший PAT/rate limit/сеть) → 502, без утечки err.message', async () => {
    // Stub console.error: the route deliberately logs the technical GitHub
    // failure server-side (see the route's comment) instead of forwarding it
    // to the client — without the stub, that log spams the test run with a
    // full stack trace. Asserting the call closes the loop: the reason must
    // still reach the server log, just not the response body.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(github, 'getBinaryFileContents').mockRejectedValue(new Error('Bad credentials'));
    const res = await app.request('/?key=cms%2Fa.png', { headers: auth });

    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('ASSET_FETCH_FAILED');
    expect(body.error.message).toBe('Не удалось загрузить картинку — попробуйте позже');
    expect(body.error.message).not.toContain('Bad credentials');
    expect(errorSpy).toHaveBeenCalled();
  });

  it('без сессии → 401', async () => {
    const res = await app.request('/?key=cms%2Fa.png');
    expect(res.status).toBe(401);
  });

  // Sessions are rows now, and `portal_sessions.client_id` cascades on delete —
  // so "a live session whose client no longer exists" is no longer even
  // representable: deleting the client takes the session with it and the request
  // dies in the middleware. That is the stronger behaviour; the handler's own
  // `if (!client)` guard stays as defence in depth for a database opened without
  // `PRAGMA foreign_keys = ON`.
  it('клиент удалён под живой сессией → 401 UNAUTHORIZED', async () => {
    const live = { cookie: sessionCookie(db, 'client1') };
    db.delete(schema.portalClients).run();

    const res = await app.request('/?key=cms%2Fa.png', { headers: live });

    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('UNAUTHORIZED');
  });

  it('слишком большой файл → 413', async () => {
    // The size cap is enforced inside getBinaryFileContents itself now (see
    // github-content.test.ts for that check's own coverage) — from the
    // route's point of view it's just another error to map, so mock the
    // error the real function throws rather than an oversized buffer it no
    // longer returns.
    vi.spyOn(github, 'getBinaryFileContents').mockRejectedValue(
      new github.AssetTooLargeError('too big'),
    );
    const res = await app.request('/?key=cms%2Fa.png', { headers: auth });
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe('TOO_LARGE');
  });
  // CMS-F20. Второй корень эндпоинта. Картинка, чьё значение начинается со
  // слэша (`/images/placeholder.svg`), лежит в `public/`; раньше портал вёл
  // на неё по адресу САЙТА клиента, и собственный CSP портала такую загрузку
  // запрещал — на живом стенде в списке товаров висела битая заглушка.
  describe('корень public/ (CMS-F20)', () => {
    it('root=public читает файл из public/, а не из src/assets', async () => {
      const spy = vi
        .spyOn(github, 'getBinaryFileContents')
        .mockResolvedValue(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const res = await app.request('/?key=images%2Fplaceholder.svg&root=public', {
        headers: auth,
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/svg+xml');
      expect(spy).toHaveBeenCalledWith(
        'acme',
        'demo',
        'public/images/placeholder.svg',
        'main',
        'ghp_pat',
        github.MAX_ASSET_BYTES,
      );
    });

    it('без root корень прежний — старые ссылки не меняют смысл', async () => {
      const spy = vi.spyOn(github, 'getBinaryFileContents').mockResolvedValue(Buffer.from([1]));
      await app.request('/?key=cms%2Fa.png', { headers: auth });
      expect(spy.mock.calls[0]![2]).toBe('src/assets/cms/a.png');
    });

    it('произвольный root отвергается — корень выбирается ИЗ ДВУХ, а не задаётся', async () => {
      const spy = vi.spyOn(github, 'getBinaryFileContents').mockResolvedValue(Buffer.from([1]));
      for (const root of ['..', '.git', 'src', '/etc', 'public/../.git']) {
        const res = await app.request(`/?key=a.png&root=${encodeURIComponent(root)}`, {
          headers: auth,
        });
        expect(res.status, root).toBe(400);
      }
      expect(spy).not.toHaveBeenCalled();
    });

    it('белый список расширений действует и на public/', async () => {
      const spy = vi.spyOn(github, 'getBinaryFileContents').mockResolvedValue(Buffer.from([1]));
      for (const key of ['.env', 'a.js', 'a.html', 'a.php', '../secrets.png']) {
        const res = await app.request(`/?key=${encodeURIComponent(key)}&root=public`, {
          headers: auth,
        });
        expect(res.status, key).toBe(400);
      }
      expect(spy).not.toHaveBeenCalled();
    });

    it('ETag-память различает корни: одинаковый key — разные файлы', async () => {
      vi.spyOn(github, 'getBinaryFileContents').mockResolvedValue(Buffer.from([1, 2, 3]));
      const assets = await app.request('/?key=logo.png', { headers: auth });
      const assetsEtag = assets.headers.get('etag')!;

      // Тот же ETag, но для ДРУГОГО корня — 304 отдавать нельзя.
      vi.spyOn(github, 'getBinaryFileContents').mockResolvedValue(Buffer.from([9, 9, 9]));
      const pub = await app.request('/?key=logo.png&root=public', {
        headers: { ...auth, 'If-None-Match': assetsEtag },
      });

      expect(pub.status).toBe(200);
      expect(Buffer.from(await pub.arrayBuffer()).equals(Buffer.from([9, 9, 9]))).toBe(true);
    });
  });
});
