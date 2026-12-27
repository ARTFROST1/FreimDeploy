import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import {
  buildAppManifest,
  createManifestState,
  consumeManifestState,
  createAppJwt,
  saveGithubAppFromManifest,
  getGithubApp,
  getGithubAppStatus,
  setInstallationId,
  clearInstallationId,
  verifyInstallationBelongsToApp,
  getInstallationToken,
  listInstallationRepos,
  repoAccessibleToInstallation,
  canonicalGithubRepo,
  GithubAppNotConfiguredError,
  __resetManifestStates,
  __resetInstallationTokenCache,
  __resetInstallationReposCache,
  type ManifestConversionResult,
} from '../github-app-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

// Fixed test RSA key pair — generated once per test-file run, not committed
// anywhere (task requirement: "JWT — подпись фиксированным тестовым PEM").
const { privateKey: TEST_PEM, publicKey: TEST_PUBLIC_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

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

describe('buildAppManifest', () => {
  it('pins the manifest fields the task spec requires', () => {
    const manifest = buildAppManifest('https://panel.example.com') as Record<string, unknown>;
    expect(manifest.public).toBe(false);
    expect(manifest.default_permissions).toEqual({ contents: 'read', metadata: 'read' });
    expect(manifest.default_events).toEqual(['push']);
    expect((manifest.hook_attributes as { url: string }).url).toBe(
      'https://panel.example.com/api/webhooks/github-app',
    );
    expect(manifest.redirect_url).toBe('https://panel.example.com/api/github-app/callback');
    expect(manifest.setup_url).toBe('https://panel.example.com/api/github-app/install-callback');
  });

  it('names each manifest uniquely so a retried submission cannot collide', () => {
    const a = buildAppManifest('https://panel.example.com') as { name: string };
    const b = buildAppManifest('https://panel.example.com') as { name: string };
    expect(a.name).not.toBe(b.name);
  });
});

describe('manifest state — one-time, TTL-bound', () => {
  it('consumes successfully exactly once', () => {
    const { state } = createManifestState();
    expect(consumeManifestState(state)).toBe(true);
    expect(consumeManifestState(state)).toBe(false);
  });

  it('rejects an unknown state', () => {
    expect(consumeManifestState('never-issued')).toBe(false);
  });

  it('expires after the 60-minute TTL', () => {
    const now = 1_000_000;
    const ttlMs = 60 * 60 * 1000;

    const { state: freshState } = createManifestState(now);
    expect(consumeManifestState(freshState, now + ttlMs - 1)).toBe(true);

    const { state: staleState } = createManifestState(now);
    expect(consumeManifestState(staleState, now + ttlMs + 1)).toBe(false);
  });
});

describe('createAppJwt', () => {
  it('signs RS256 with iat -60s / exp +8min / iss=appId, verifiable by the public key', () => {
    const now = 1_700_000_000;
    const token = createAppJwt(12345, TEST_PEM, now);
    const parts = token.split('.');
    expect(parts).toHaveLength(3);
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });

    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    expect(payload).toEqual({ iat: now - 60, exp: now + 8 * 60, iss: '12345' });

    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`);
    expect(verifier.verify(TEST_PUBLIC_KEY, Buffer.from(sigB64, 'base64url'))).toBe(true);
  });
});

describe('App persistence (single-row table)', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
  });

  it('getGithubApp is null before anything is saved', () => {
    expect(getGithubApp(db)).toBeNull();
    expect(getGithubAppStatus(db)).toEqual({
      configured: false,
      appId: null,
      slug: null,
      htmlUrl: null,
      installationId: null,
      installed: false,
      onboarding: 'done',
    });
  });

  it('saves, encrypts secrets, and reports status', () => {
    saveGithubAppFromManifest(db, manifestConversion());
    const row = getGithubApp(db);
    expect(row?.appId).toBe(42);
    expect(row?.slug).toBe('frostdeploy-abc123');
    // Encrypted, not plaintext.
    expect(row?.clientSecretEnc).not.toBe('client-secret-value');
    expect(row?.webhookSecretEnc).not.toBe('webhook-secret-value');
    expect(row?.pemEnc).not.toBe(TEST_PEM);
    expect(row?.installationId).toBeNull();

    expect(getGithubAppStatus(db)).toEqual({
      configured: true,
      appId: 42,
      slug: 'frostdeploy-abc123',
      htmlUrl: 'https://github.com/apps/frostdeploy-abc123',
      installationId: null,
      installed: false,
      onboarding: 'done',
    });
  });

  it('re-saving replaces the single row rather than accumulating', () => {
    saveGithubAppFromManifest(db, manifestConversion({ id: 1, slug: 'first' }));
    saveGithubAppFromManifest(db, manifestConversion({ id: 2, slug: 'second' }));
    const rows = db.select().from(schema.githubApps).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.slug).toBe('second');
  });

  it('setInstallationId / clearInstallationId round-trip and report installed:true', () => {
    saveGithubAppFromManifest(db, manifestConversion());
    setInstallationId(db, 999);
    expect(getGithubAppStatus(db).installed).toBe(true);
    expect(getGithubAppStatus(db).installationId).toBe(999);

    expect(clearInstallationId(db, 999)).toBe(true);
    expect(getGithubAppStatus(db).installed).toBe(false);
  });

  it('clearInstallationId ignores a stale id that no longer matches (duplicate/late "deleted" delivery)', () => {
    saveGithubAppFromManifest(db, manifestConversion());
    setInstallationId(db, 111);
    setInstallationId(db, 222); // installation replaced
    expect(clearInstallationId(db, 111)).toBe(false);
    expect(getGithubAppStatus(db).installationId).toBe(222);
  });
});

describe('verifyInstallationBelongsToApp — anti-confused-deputy', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    saveGithubAppFromManifest(db, manifestConversion({ id: 42 }));
  });

  it('accepts an installation whose app_id matches ours', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ app_id: 42 }), { status: 200 })),
    );
    await expect(verifyInstallationBelongsToApp(db, 555)).resolves.toBe(true);
  });

  it('rejects an installation belonging to a DIFFERENT app (mocked API returns a different app_id)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ app_id: 99999 }), { status: 200 })),
    );
    await expect(verifyInstallationBelongsToApp(db, 555)).resolves.toBe(false);
  });

  it('rejects on a non-ok GitHub response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 404 })),
    );
    await expect(verifyInstallationBelongsToApp(db, 555)).resolves.toBe(false);
  });

  it('rejects when no App is configured at all', async () => {
    const emptyDb = makeDb();
    await expect(verifyInstallationBelongsToApp(emptyDb, 555)).resolves.toBe(false);
  });
});

describe('getInstallationToken', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    saveGithubAppFromManifest(db, manifestConversion({ id: 42 }));
    setInstallationId(db, 777);
  });

  it('throws GithubAppNotConfiguredError when no installation is set', async () => {
    const notInstalled = makeDb();
    saveGithubAppFromManifest(notInstalled, manifestConversion());
    await expect(getInstallationToken(notInstalled)).rejects.toBeInstanceOf(
      GithubAppNotConfiguredError,
    );
  });

  it('mints a token via the GitHub API and caches it', async () => {
    const fetchMock = vi.fn(
      async (_url: string) =>
        new Response(JSON.stringify({ token: 'ghs_minted', expires_at: '2026-01-01T01:00:00Z' }), {
          status: 201,
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const now = new Date('2026-01-01T00:00:00Z').getTime();
    const token = await getInstallationToken(db, now);
    expect(token).toBe('ghs_minted');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.github.com/app/installations/777/access_tokens',
    );

    // Cached: a second call within the freshness window does not refetch.
    const token2 = await getInstallationToken(db, now + 1000);
    expect(token2).toBe('ghs_minted');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refetches once the cached token is within the 5-minute refresh margin', async () => {
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        call++;
        return new Response(
          JSON.stringify({ token: `ghs_${call}`, expires_at: '2026-01-01T01:00:00Z' }),
          { status: 201 },
        );
      }),
    );

    const start = new Date('2026-01-01T00:00:00Z').getTime();
    const first = await getInstallationToken(db, start);
    expect(first).toBe('ghs_1');

    // 56 minutes later: inside the 5-minute-before-expiry margin.
    const later = start + 56 * 60 * 1000;
    const second = await getInstallationToken(db, later);
    expect(second).toBe('ghs_2');
  });

  it('throws on a non-ok token-mint response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('boom', { status: 500 })),
    );
    await expect(getInstallationToken(db)).rejects.toThrow();
  });
});

/**
 * Кэш токена и кэш списка репозиториев — процесс-локальные, а строка App'а
 * заменяемая. Пока обоими кэшами ключевал ОДИН `installationId`, любая
 * пересборка App'а, оставившая тот же номер установки, отдавала токен,
 * выписанный под ЧУЖОЙ приватный ключ (§4.1).
 *
 * Практических путей туда два, и оба не экзотика:
 *   * переустановка того же App'а: `installation.deleted` чистит
 *     `installation_id`, владелец ставит App заново, GitHub может выдать тот
 *     же номер. Токен, выписанный до удаления, GitHub уже отозвал — панель
 *     до 55 минут ходила бы с мёртвым токеном и получала 401 на каждый
 *     деплой;
 *   * пересоздание App'а через manifest-flow: `saveGithubAppFromManifest`
 *     сносит строку и кладёт новую (новый `app_id`, новый PEM), а кэш
 *     переживал это молча.
 *
 * Сброс тестовым сидом `__resetInstallationTokenCache` был единственным — то
 * есть в продакшне не сбрасывалось вообще ничего.
 */
describe('§4.1: кэши не переживают смену App или переустановку', () => {
  let db: DbClient;
  const tokenResponse = (token: string) =>
    new Response(JSON.stringify({ token, expires_at: '2026-01-01T01:00:00Z' }), { status: 201 });

  beforeEach(() => {
    db = makeDb();
    saveGithubAppFromManifest(db, manifestConversion({ id: 42 }));
    setInstallationId(db, 777);
  });

  it('пересоздание App с тем же installation_id не отдаёт старый токен', async () => {
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => tokenResponse(`ghs_${++call}`)),
    );
    const now = new Date('2026-01-01T00:00:00Z').getTime();
    expect(await getInstallationToken(db, now)).toBe('ghs_1');

    // Тот же номер установки, ДРУГОЕ приложение: другой app_id, другой PEM.
    saveGithubAppFromManifest(db, manifestConversion({ id: 4242, slug: 'frostdeploy-new' }));
    setInstallationId(db, 777);

    expect(await getInstallationToken(db, now + 1000)).toBe('ghs_2');
  });

  it('переустановка того же App (clear → set) тоже сбрасывает токен', async () => {
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => tokenResponse(`ghs_${++call}`)),
    );
    const now = new Date('2026-01-01T00:00:00Z').getTime();
    expect(await getInstallationToken(db, now)).toBe('ghs_1');

    // GitHub отзывает токен в момент удаления установки; номер может
    // повториться при повторной установке.
    clearInstallationId(db, 777);
    setInstallationId(db, 777);

    expect(await getInstallationToken(db, now + 1000)).toBe('ghs_2');
  });

  it('кэш списка репозиториев сбрасывается там же', async () => {
    const reposResponse = (name: string) =>
      new Response(
        JSON.stringify({
          repositories: [{ id: 1, full_name: name, private: false, default_branch: 'main' }],
        }),
        { status: 200 },
      );
    let repoCall = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        String(url).includes('access_tokens')
          ? tokenResponse('ghs_x')
          : reposResponse(`owner/repo-${++repoCall}`),
      ),
    );
    const now = new Date('2026-01-01T00:00:00Z').getTime();
    expect((await listInstallationRepos(db, { now }))[0]?.fullName).toBe('owner/repo-1');

    saveGithubAppFromManifest(db, manifestConversion({ id: 4242 }));
    setInstallationId(db, 777);

    // TTL кэша — минута, и она ещё не вышла: список обязан обновиться из-за
    // смены App'а, а не из-за истечения времени.
    expect((await listInstallationRepos(db, { now: now + 1000 }))[0]?.fullName).toBe(
      'owner/repo-2',
    );
  });
});

describe('listInstallationRepos — кэш списка (QA-волна 2)', () => {
  // `repoAccessibleToInstallation` зовётся из `resolveGithubToken`, то есть на
  // КАЖДОМ обращении к GitHub (коммиты, ветки, детект, деплой) — после
  // починки F-7 это девять точек вызова вместо одной. Без кэша каждая из них
  // заново пагинировала весь список установки: на живом стенде
  // `GET /api/github-app/repos` занимал 622 мс при 70 репозиториях.
  let db: DbClient;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    db = makeDb();
    saveGithubAppFromManifest(db, manifestConversion({ id: 42 }));
    setInstallationId(db, 777);
    fetchMock = vi.fn(async (url: string) => {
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
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  const repoCalls = () =>
    fetchMock.mock.calls.filter((c) => String(c[0]).includes('installation/repositories')).length;

  it('второй вызов подряд не ходит в GitHub повторно', async () => {
    await listInstallationRepos(db);
    await listInstallationRepos(db);
    expect(repoCalls()).toBe(1);
  });

  it('проверка покрытия репозитория тоже идёт через кэш', async () => {
    await repoAccessibleToInstallation(db, 'https://github.com/acme/one');
    await repoAccessibleToInstallation(db, 'https://github.com/acme/one');
    await repoAccessibleToInstallation(db, 'https://github.com/acme/other');
    expect(repoCalls()).toBe(1);
  });

  it('сброс кэша заставляет сходить заново', async () => {
    await listInstallationRepos(db);
    __resetInstallationReposCache();
    await listInstallationRepos(db);
    expect(repoCalls()).toBe(2);
  });

  it('смена установки инвалидирует кэш — чужой список не переживает переустановку', async () => {
    await listInstallationRepos(db);
    setInstallationId(db, 888);
    await listInstallationRepos(db);
    expect(repoCalls()).toBe(2);
  });
});

describe('listInstallationRepos — full Link-header pagination', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    saveGithubAppFromManifest(db, manifestConversion({ id: 42 }));
    setInstallationId(db, 777);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('access_tokens')) {
          return new Response(
            JSON.stringify({ token: 'ghs_x', expires_at: '2099-01-01T00:00:00Z' }),
            { status: 201 },
          );
        }
        if (url.includes('page=2')) {
          return new Response(
            JSON.stringify({
              repositories: [
                { id: 2, full_name: 'acme/two', private: false, default_branch: 'main' },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            repositories: [{ id: 1, full_name: 'acme/one', private: true, default_branch: 'main' }],
          }),
          {
            status: 200,
            headers: {
              Link: '<https://api.github.com/installation/repositories?per_page=100&page=2>; rel="next"',
            },
          },
        );
      }),
    );
  });

  it('follows rel="next" until exhausted', async () => {
    const repos = await listInstallationRepos(db);
    expect(repos).toEqual([
      { id: 1, fullName: 'acme/one', private: true, defaultBranch: 'main' },
      { id: 2, fullName: 'acme/two', private: false, defaultBranch: 'main' },
    ]);
  });

  it('repoAccessibleToInstallation matches case-insensitively and across URL shapes', async () => {
    await expect(repoAccessibleToInstallation(db, 'https://github.com/ACME/One.git')).resolves.toBe(
      true,
    );
    await expect(repoAccessibleToInstallation(db, 'git@github.com:acme/two.git')).resolves.toBe(
      true,
    );
    await expect(repoAccessibleToInstallation(db, 'acme/not-installed')).resolves.toBe(false);
  });
});

describe('canonicalGithubRepo', () => {
  it.each([
    ['https://github.com/acme/shop', 'acme/shop'],
    ['https://github.com/acme/shop.git', 'acme/shop'],
    ['https://github.com/ACME/Shop.git', 'acme/shop'],
    ['git@github.com:acme/shop.git', 'acme/shop'],
    ['acme/shop', 'acme/shop'],
    ['/acme/shop/', 'acme/shop'],
    ['acme/shop?tab=readme', 'acme/shop'],
  ])('%s -> %s', (input, expected) => {
    expect(canonicalGithubRepo(input)).toBe(expected);
  });

  it.each([null, undefined, '', '   '])('rejects %j', (input) => {
    expect(canonicalGithubRepo(input)).toBeNull();
  });

  // Review fix (task П3 L1): a URL/scp-address naming an explicit non-github
  // host must NOT canonicalize to the same string as a same-named github.com
  // repo — that let a genuine GitHub push fan out to an unrelated project
  // whose repoUrl merely shared an owner/repo path on a different host.
  it.each([
    'https://gitlab.com/acme/shop',
    'https://gitlab.com/acme/shop.git',
    'https://bitbucket.org/acme/shop',
    'git@gitlab.com:acme/shop.git',
    'http://internal-git.example.com/acme/shop',
  ])('rejects an explicit non-github host: %s', (input) => {
    expect(canonicalGithubRepo(input)).toBeNull();
  });

  it('a github.com URL and a same-path gitlab.com URL do NOT canonicalize equal', () => {
    expect(canonicalGithubRepo('https://github.com/acme/shop')).toBe('acme/shop');
    expect(canonicalGithubRepo('https://gitlab.com/acme/shop')).not.toBe(
      canonicalGithubRepo('https://github.com/acme/shop'),
    );
  });

  it('a bare "owner/repo" (no host at all — a webhook payload full_name) is still accepted', () => {
    expect(canonicalGithubRepo('acme/shop')).toBe('acme/shop');
  });
});

describe('GitHub API request timeouts (task П3 M2)', () => {
  let db: DbClient;
  const timeoutSpy = () => vi.spyOn(AbortSignal, 'timeout');

  beforeEach(() => {
    db = makeDb();
    saveGithubAppFromManifest(db, manifestConversion({ id: 42 }));
    setInstallationId(db, 777);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('getInstallationToken (deploy path) requests a 30s AbortSignal.timeout', async () => {
    const spy = timeoutSpy();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ token: 'ghs_x', expires_at: '2099-01-01T00:00:00Z' }), {
            status: 201,
          }),
      ),
    );
    await getInstallationToken(db);
    expect(spy).toHaveBeenCalledWith(30_000);
  });

  it('listInstallationRepos (deploy path) requests a 30s AbortSignal.timeout', async () => {
    const spy = timeoutSpy();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('access_tokens')) {
          return new Response(
            JSON.stringify({ token: 'ghs_x', expires_at: '2099-01-01T00:00:00Z' }),
            { status: 201 },
          );
        }
        return new Response(JSON.stringify({ repositories: [] }), { status: 200 });
      }),
    );
    await listInstallationRepos(db);
    // Called for both the token mint and the listing request — both on the
    // deploy-path 30s budget.
    expect(spy).toHaveBeenCalledWith(30_000);
    expect(spy).not.toHaveBeenCalledWith(120_000);
  });

  it('verifyInstallationBelongsToApp (setup-flow path) requests a 120s AbortSignal.timeout', async () => {
    const spy = timeoutSpy();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ app_id: 42 }), { status: 200 })),
    );
    await verifyInstallationBelongsToApp(db, 555);
    expect(spy).toHaveBeenCalledWith(120_000);
  });

  // Re-review fix: the webhook caller (installation.created, task П3 L2)
  // cannot afford the 120s owner-browser default — GitHub expects the
  // delivery acknowledged in seconds. An explicit third argument overrides it.
  it('verifyInstallationBelongsToApp honours an explicit short timeoutMs (webhook caller)', async () => {
    const spy = timeoutSpy();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ app_id: 42 }), { status: 200 })),
    );
    await verifyInstallationBelongsToApp(db, 555, 10_000);
    expect(spy).toHaveBeenCalledWith(10_000);
    expect(spy).not.toHaveBeenCalledWith(120_000);
  });

  it('exchangeManifestCode (setup-flow path) requests a 120s AbortSignal.timeout', async () => {
    const spy = timeoutSpy();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(manifestConversion()), { status: 200 })),
    );
    const { exchangeManifestCode } = await import('../github-app-service.js');
    await exchangeManifestCode('code123');
    expect(spy).toHaveBeenCalledWith(120_000);
  });

  // "зависший fetch (мок never-resolve c соблюдением AbortSignal) даёт отказ
  // по таймауту → фолбэк" — simulate the timeout firing (via a controllable
  // signal standing in for AbortSignal.timeout's real one, so this doesn't
  // block on a real 30s wall-clock wait) and confirm the deploy-path call
  // rejects instead of hanging forever.
  it('a hung fetch that respects the AbortSignal is aborted, not left hanging forever', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      expect(ms).toBe(30_000);
      return controller.signal;
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, opts?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
            });
          }),
      ),
    );

    const pending = getInstallationToken(db);
    // Simulate AbortSignal.timeout(30_000) firing, without a real 30s wait.
    controller.abort();

    await expect(pending).rejects.toThrow();
  });

  it('the credential provider falls back to PAT when the mint hangs and then times out', async () => {
    const { setEncryptedSetting } = await import('../settings-service.js');
    const { GithubAppCredentialProvider } = await import('../repo-credentials.js');
    setEncryptedSetting(db, 'github_pat', 'ghp_fallback123');

    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => controller.signal);
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, opts?: { signal?: AbortSignal }) => {
        if (url.includes('installation/repositories')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                repositories: [
                  { id: 1, full_name: 'acme/shop', private: true, default_branch: 'main' },
                ],
              }),
              { status: 200 },
            ),
          );
        }
        // access_tokens: hangs until the signal aborts.
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
          });
        });
      }),
    );

    const pending = new GithubAppCredentialProvider(db).resolveRepoCredentials(
      'https://github.com/acme/shop',
    );
    controller.abort();

    await expect(pending).resolves.toEqual({
      username: 'x-access-token',
      password: 'ghp_fallback123',
    });
  });
});
