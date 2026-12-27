import { describe, it, expect, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { generateKeyPairSync } from 'node:crypto';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { auditLog, users } from '@fd/db';
import type { DbClient } from '@fd/db';
import { createGithubAppRouter } from '../github-app.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';
import {
  setSetting,
  getGithubOnboarding,
  setGithubOnboarding,
} from '../../services/settings-service.js';
import {
  createManifestState,
  getGithubApp,
  saveGithubAppFromManifest,
  __resetManifestStates,
  __resetInstallationTokenCache,
  __resetInstallationReposCache,
  type ManifestConversionResult,
} from '../../services/github-app-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const { privateKey: TEST_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  // `audit_log.user_id` is a real FK; without this row an entry would be
  // dropped silently (recordAudit never throws) and the audit assertions
  // below would pass for the wrong reason.
  db.insert(users)
    .values({ id: 'test-user-id', username: 'owner', passwordHash: 'x', role: 'owner' })
    .run();
  return db;
}

const auditEvents = (db: DbClient): string[] =>
  db
    .select()
    .from(auditLog)
    .all()
    .map((e) => e.event);

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  // Task П4: these mount a single router without the real middleware stack, so
  // nothing would put a caller on the context and every `requirePermission`
  // gate would answer 403 — correct fail-closed behaviour, hence the explicit
  // owner here. Role-specific refusals are covered by permissions.test.ts.
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/github-app', createGithubAppRouter());
  return app;
}

function manifestConversion(
  overrides: Partial<ManifestConversionResult> = {},
): ManifestConversionResult {
  return {
    id: 42,
    slug: 'frostdeploy-abc123',
    html_url: 'https://github.com/apps/frostdeploy-abc123',
    client_id: 'Iv1.client',
    client_secret: 'client-secret-value',
    webhook_secret: 'webhook-secret-value',
    pem: TEST_PEM,
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  __resetManifestStates();
  __resetInstallationTokenCache();
  __resetInstallationReposCache();
});

describe('POST /api/github-app/manifest-state', () => {
  it('returns a state + manifest built off the CONFIGURED panel domain, and a matching createUrl', async () => {
    const db = makeDb();
    setSetting(db, 'admin_domain', 'panel.example.com');
    const app = makeApp(db);

    const res = await app.request('/api/github-app/manifest-state', {
      method: 'POST',
      headers: { host: 'panel.example.com' },
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      success: boolean;
      data: { state: string; manifest: Record<string, unknown>; createUrl: string };
    };
    expect(json.success).toBe(true);
    expect(json.data.state).toMatch(/^[0-9a-f]{64}$/);
    expect(json.data.createUrl).toBe(
      `https://github.com/settings/apps/new?state=${json.data.state}`,
    );
    const hook = json.data.manifest.hook_attributes as { url: string };
    expect(hook.url).toBe('https://panel.example.com/api/webhooks/github-app');
  });

  /**
   * §4.1. Заголовок `Host` — это ввод КЛИЕНТА. За доверенным Caddy он
   * подделан быть не может, но панель слушает и свой порт напрямую, и там
   * подделка обошлась бы дорого: `hook_attributes.url` и `redirect_url`
   * уезжают В GITHUB и становятся адресами, по которым GitHub потом шлёт
   * вебхуки и возвращает одноразовый `code` создания App'а.
   *
   * У панели есть собственное имя, которое она про себя знает, —
   * `admin_domain`, иначе `platform_domain` (`panelDomainSite`). Оно и есть
   * источник правды: тот же адрес, по которому панель настраивает себе
   * маршрут в Caddy.
   */
  it('игнорирует подделанный Host — манифест строится по настройке', async () => {
    const db = makeDb();
    setSetting(db, 'admin_domain', 'panel.example.com');
    const app = makeApp(db);

    const res = await app.request('/api/github-app/manifest-state', {
      method: 'POST',
      headers: { host: 'attacker.example.net' },
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { manifest: Record<string, unknown> } };
    const manifest = json.data.manifest;
    expect((manifest.hook_attributes as { url: string }).url).toBe(
      'https://panel.example.com/api/webhooks/github-app',
    );
    expect(manifest.redirect_url).toBe('https://panel.example.com/api/github-app/callback');
    expect(manifest.setup_url).toBe('https://panel.example.com/api/github-app/install-callback');
    expect(JSON.stringify(manifest)).not.toContain('attacker.example.net');
  });

  it('platform_domain годится, когда отдельного admin_domain нет', async () => {
    const db = makeDb();
    setSetting(db, 'platform_domain', 'freim.example.org');
    const app = makeApp(db);

    const res = await app.request('/api/github-app/manifest-state', {
      method: 'POST',
      headers: { host: '127.0.0.1:9000' },
    });

    const json = (await res.json()) as { data: { manifest: Record<string, unknown> } };
    expect((json.data.manifest.hook_attributes as { url: string }).url).toBe(
      'https://freim.example.org/api/webhooks/github-app',
    );
  });

  /**
   * Отказ, а не молчаливый откат на `Host`. App, созданный с адресом
   * `127.0.0.1:9000`, ломается ПО ПОСТРОЕНИЮ: GitHub физически не может
   * доставить туда вебхук, то есть автодеплой не заработает никогда, а
   * узнается это через недели «почему-то не деплоится». Отказ называет
   * недостающий шаг.
   */
  it('без настроенного домена панели отказывает действенно, а не строит битый App', async () => {
    const db = makeDb();
    const app = makeApp(db);

    const res = await app.request('/api/github-app/manifest-state', {
      method: 'POST',
      headers: { host: '127.0.0.1:9000' },
    });

    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { code: string; message: string } };
    expect(json.error.code).toBe('PANEL_DOMAIN_REQUIRED');
    expect(json.error.message).toMatch(/домен/i);
  });

  it('голый IP в platform_domain доменом не считается', async () => {
    const db = makeDb();
    setSetting(db, 'platform_domain', '203.0.113.10');
    const app = makeApp(db);

    const res = await app.request('/api/github-app/manifest-state', {
      method: 'POST',
      headers: { host: '203.0.113.10' },
    });

    expect(res.status).toBe(400);
  });
});

describe('GET /api/github-app/callback', () => {
  it('missing state/code -> redirect with ?error=state', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const res = await app.request('/api/github-app/callback', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/settings/github?error=state');
  });

  it('unknown/expired state -> redirect with ?error=state, code never exchanged', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await app.request('/api/github-app/callback?code=abc&state=never-issued', {
      redirect: 'manual',
    });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/settings/github?error=state');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('valid state + successful exchange -> saves the App and redirects to the install URL', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const { state } = createManifestState();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(manifestConversion()), { status: 200 })),
    );

    const res = await app.request(`/api/github-app/callback?code=xyz&state=${state}`, {
      redirect: 'manual',
    });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(
      'https://github.com/apps/frostdeploy-abc123/installations/new',
    );
    expect(getGithubApp(db)?.appId).toBe(42);

    /*
     * Финальное ревью, F3. This is the moment the panel takes custody of an
     * App private key that signs requests for every repository the App is
     * later installed on — the single widest credential the panel holds after
     * the SSH keys. Identifiers only: the three secret columns must not appear
     * anywhere in the entry.
     */
    const entries = db.select().from(auditLog).all();
    expect(entries.map((e) => e.event)).toEqual(['github_app.created']);
    expect(JSON.parse(entries[0]!.details ?? '{}')).toEqual({
      appId: 42,
      slug: 'frostdeploy-abc123',
    });
    const serialised = JSON.stringify(entries[0]);
    expect(serialised).not.toContain('client-secret-value');
    expect(serialised).not.toContain('BEGIN PRIVATE KEY');
  });

  it('does NOT journal a failed exchange', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const { state } = createManifestState();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 500 })),
    );

    await app.request(`/api/github-app/callback?code=xyz&state=${state}`, { redirect: 'manual' });

    // An exchange that did not happen is not an event — and this path is
    // reachable by anyone able to steer the owner's browser to a link, so a
    // line per attempt would be a trail somebody else can write into.
    expect(auditEvents(db)).toEqual([]);
  });

  it('state is one-time: a second callback with the same state is rejected', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const { state } = createManifestState();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(manifestConversion()), { status: 200 })),
    );

    const first = await app.request(`/api/github-app/callback?code=xyz&state=${state}`, {
      redirect: 'manual',
    });
    expect(first.status).toBe(302);
    expect(first.headers.get('location')).not.toContain('error');

    const second = await app.request(`/api/github-app/callback?code=xyz&state=${state}`, {
      redirect: 'manual',
    });
    expect(second.headers.get('location')).toBe('/settings/github?error=state');
  });

  it('a failed manifest exchange -> redirect ?error=exchange, nothing persisted', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const { state } = createManifestState();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('boom', { status: 500 })),
    );

    const res = await app.request(`/api/github-app/callback?code=xyz&state=${state}`, {
      redirect: 'manual',
    });

    expect(res.headers.get('location')).toBe('/settings/github?error=exchange');
    expect(getGithubApp(db)).toBeNull();
  });

  // Минор ревью task-6: `postGithubRedirectBase` уже покрыта для
  // `/install-callback` (describe «онбординг pending» ниже), но не для
  // `/callback` — тот же хелпер, тот же риск регрессии (перестановка строк
  // вычисления базы и записи состояния), только для ветки ошибок манифеста
  // (`error=state|exchange`), не установки.
  describe('онбординг pending/done: база редиректа (спека §6)', () => {
    it('при pending: отсутствие state/code уводит на /welcome/github?error=state', async () => {
      const db = makeDb();
      setGithubOnboarding(db, 'pending');
      const app = makeApp(db);

      const res = await app.request('/api/github-app/callback', { redirect: 'manual' });

      expect(res.headers.get('location')).toBe('/welcome/github?error=state');
    });

    it('при pending: провал обмена кодом уводит на /welcome/github?error=exchange', async () => {
      const db = makeDb();
      setGithubOnboarding(db, 'pending');
      const app = makeApp(db);
      const { state } = createManifestState();
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('boom', { status: 500 })),
      );

      const res = await app.request(`/api/github-app/callback?code=xyz&state=${state}`, {
        redirect: 'manual',
      });

      expect(res.headers.get('location')).toBe('/welcome/github?error=exchange');
    });

    it('при done (по умолчанию): те же ошибки уводят на /settings/github', async () => {
      const db = makeDb();
      const app = makeApp(db);

      const res = await app.request('/api/github-app/callback', { redirect: 'manual' });

      expect(res.headers.get('location')).toBe('/settings/github?error=state');
    });
  });
});

describe('GET /api/github-app/install-callback', () => {
  it('missing installation_id -> redirect ?error=install', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const res = await app.request('/api/github-app/install-callback', { redirect: 'manual' });
    expect(res.headers.get('location')).toBe('/settings/github?error=install');
  });

  it('non-numeric installation_id -> redirect ?error=install', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const res = await app.request('/api/github-app/install-callback?installation_id=abc', {
      redirect: 'manual',
    });
    expect(res.headers.get('location')).toBe('/settings/github?error=install');
  });

  it('setup_action=request -> redirect ?installRequested=1, nothing persisted', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const res = await app.request('/api/github-app/install-callback?setup_action=request', {
      redirect: 'manual',
    });
    expect(res.headers.get('location')).toBe('/settings/github?installRequested=1');
  });

  it('an installation belonging to a DIFFERENT app -> redirect ?error=install, id not saved', async () => {
    const db = makeDb();
    saveGithubAppFromManifest(db, manifestConversion({ id: 42 }));
    const app = makeApp(db);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ app_id: 999999 }), { status: 200 })),
    );

    const res = await app.request(
      '/api/github-app/install-callback?installation_id=555&setup_action=install',
      { redirect: 'manual' },
    );

    expect(res.headers.get('location')).toBe('/settings/github?error=install');
    expect(getGithubApp(db)?.installationId).toBeNull();
    // `installation_id` is untrusted query input until it has been confirmed
    // against GitHub under the App's own JWT — journalling it before that
    // would let anyone able to steer the owner's browser write into the trail.
    expect(auditEvents(db)).toEqual([]);
  });

  it('a verified installation -> saves installationId and redirects ?installed=1', async () => {
    const db = makeDb();
    saveGithubAppFromManifest(db, manifestConversion({ id: 42 }));
    const app = makeApp(db);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ app_id: 42 }), { status: 200 })),
    );

    const res = await app.request(
      '/api/github-app/install-callback?installation_id=555&setup_action=install',
      { redirect: 'manual' },
    );

    expect(res.headers.get('location')).toBe('/settings/github?installed=1');
    expect(getGithubApp(db)?.installationId).toBe(555);

    const entries = db.select().from(auditLog).all();
    expect(entries.map((e) => e.event)).toEqual(['github_app.installed']);
    expect(JSON.parse(entries[0]!.details ?? '{}')).toEqual({ installationId: 555 });
  });

  // Task 3: while onboarding is `pending`, GitHub's redirects come back to the
  // onboarding screen instead of the settings page — and a successful install
  // is the moment onboarding closes out to `done`.
  describe('онбординг pending', () => {
    it('при pending уводит на /welcome/github и ставит done', async () => {
      const db = makeDb();
      saveGithubAppFromManifest(db, manifestConversion({ id: 42 }));
      setGithubOnboarding(db, 'pending');
      const app = makeApp(db);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ app_id: 42 }), { status: 200 })),
      );

      const res = await app.request(
        '/api/github-app/install-callback?installation_id=555&setup_action=install',
        { redirect: 'manual' },
      );

      expect(res.headers.get('location')).toBe('/welcome/github?installed=1');
      expect(getGithubOnboarding(db)).toBe('done');
    });

    it('при done уводит на /settings/github', async () => {
      const db = makeDb();
      saveGithubAppFromManifest(db, manifestConversion({ id: 42 }));
      const app = makeApp(db);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ app_id: 42 }), { status: 200 })),
      );

      const res = await app.request(
        '/api/github-app/install-callback?installation_id=555&setup_action=install',
        { redirect: 'manual' },
      );

      expect(res.headers.get('location')).toBe('/settings/github?installed=1');
    });

    it('installRequested/ошибки при pending тоже возвращают на /welcome/github, без перевода в done', async () => {
      const db = makeDb();
      setGithubOnboarding(db, 'pending');
      const app = makeApp(db);

      const requested = await app.request('/api/github-app/install-callback?setup_action=request', {
        redirect: 'manual',
      });
      expect(requested.headers.get('location')).toBe('/welcome/github?installRequested=1');
      expect(getGithubOnboarding(db)).toBe('pending');

      const errored = await app.request('/api/github-app/install-callback?installation_id=abc', {
        redirect: 'manual',
      });
      expect(errored.headers.get('location')).toBe('/welcome/github?error=install');
      expect(getGithubOnboarding(db)).toBe('pending');
    });
  });
});

describe('GET /api/github-app/status', () => {
  it('reports not configured on an empty install', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const res = await app.request('/api/github-app/status');
    expect(await res.json()).toEqual({
      success: true,
      data: {
        configured: false,
        appId: null,
        slug: null,
        htmlUrl: null,
        installationId: null,
        installed: false,
        onboarding: 'done',
      },
    });
  });
});

describe('GET /api/github-app/repos', () => {
  it('returns the installation repo list', async () => {
    const db = makeDb();
    saveGithubAppFromManifest(db, manifestConversion({ id: 42 }));
    const { setInstallationId } = await import('../../services/github-app-service.js');
    setInstallationId(db, 777);
    const app = makeApp(db);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('access_tokens')) {
          return new Response(
            JSON.stringify({ token: 'ghs_x', expires_at: '2099-01-01T00:00:00Z' }),
            { status: 201 },
          );
        }
        return new Response(
          JSON.stringify({
            repositories: [{ id: 1, full_name: 'acme/one', private: true, default_branch: 'main' }],
          }),
          { status: 200 },
        );
      }),
    );

    const res = await app.request('/api/github-app/repos');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      data: [{ id: 1, fullName: 'acme/one', private: true, defaultBranch: 'main' }],
    });
  });

  it('502s with a GITHUB_APP_ERROR envelope when GitHub is unreachable', async () => {
    const db = makeDb();
    saveGithubAppFromManifest(db, manifestConversion({ id: 42 }));
    const { setInstallationId } = await import('../../services/github-app-service.js');
    setInstallationId(db, 777);
    const app = makeApp(db);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('boom', { status: 500 })),
    );

    const res = await app.request('/api/github-app/repos');
    expect(res.status).toBe(502);
    const json = (await res.json()) as { success: boolean; error: { code: string } };
    expect(json.success).toBe(false);
    expect(json.error.code).toBe('GITHUB_APP_ERROR');
  });
});
