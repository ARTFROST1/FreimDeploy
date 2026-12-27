import { describe, it, expect, afterEach, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import { GithubAppCredentialProvider } from '../repo-credentials.js';
import {
  saveGithubAppFromManifest,
  setInstallationId,
  __resetInstallationTokenCache,
  __resetInstallationReposCache,
  type ManifestConversionResult,
} from '../github-app-service.js';
import { setEncryptedSetting } from '../settings-service.js';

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
  return db;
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

function stubReposAndToken(accessibleFullName: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.includes('access_tokens')) {
        return new Response(
          JSON.stringify({ token: 'ghs_installation_token', expires_at: '2099-01-01T00:00:00Z' }),
          { status: 201 },
        );
      }
      return new Response(
        JSON.stringify({
          repositories: [
            { id: 1, full_name: accessibleFullName, private: true, default_branch: 'main' },
          ],
        }),
        { status: 200 },
      );
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  __resetInstallationTokenCache();
  __resetInstallationReposCache();
});

// "credential provider — App настроен → x-access-token, не настроен → PAT" (task П3 requirement 25).
describe('GithubAppCredentialProvider.resolveRepoCredentials', () => {
  it('App configured, installed, and the repo is accessible -> installation token as x-access-token', async () => {
    const db = makeDb();
    saveGithubAppFromManifest(db, manifestConversion());
    setInstallationId(db, 777);
    stubReposAndToken('acme/shop');

    const creds = await new GithubAppCredentialProvider(db).resolveRepoCredentials(
      'https://github.com/acme/shop',
    );

    expect(creds).toEqual({ username: 'x-access-token', password: 'ghs_installation_token' });
  });

  it('App not configured at all -> falls back to the stored PAT', async () => {
    const db = makeDb();
    setEncryptedSetting(db, 'github_pat', 'ghp_stored123');

    const creds = await new GithubAppCredentialProvider(db).resolveRepoCredentials(
      'https://github.com/acme/shop',
    );

    expect(creds).toEqual({ username: 'x-access-token', password: 'ghp_stored123' });
  });

  it("App configured but the repo is NOT one of the installation's -> falls back to PAT", async () => {
    const db = makeDb();
    saveGithubAppFromManifest(db, manifestConversion());
    setInstallationId(db, 777);
    stubReposAndToken('acme/other-repo');
    setEncryptedSetting(db, 'github_pat', 'ghp_stored123');

    const creds = await new GithubAppCredentialProvider(db).resolveRepoCredentials(
      'https://github.com/acme/shop',
    );

    expect(creds).toEqual({ username: 'x-access-token', password: 'ghp_stored123' });
  });

  it('App configured but not yet installed -> falls back to PAT', async () => {
    const db = makeDb();
    saveGithubAppFromManifest(db, manifestConversion());
    setEncryptedSetting(db, 'github_pat', 'ghp_stored123');

    const creds = await new GithubAppCredentialProvider(db).resolveRepoCredentials(
      'https://github.com/acme/shop',
    );

    expect(creds).toEqual({ username: 'x-access-token', password: 'ghp_stored123' });
  });

  it('App eligible but token minting fails (GitHub outage) -> falls back to PAT rather than breaking the deploy', async () => {
    const db = makeDb();
    saveGithubAppFromManifest(db, manifestConversion());
    setInstallationId(db, 777);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('boom', { status: 500 })),
    );
    setEncryptedSetting(db, 'github_pat', 'ghp_stored123');

    const creds = await new GithubAppCredentialProvider(db).resolveRepoCredentials(
      'https://github.com/acme/shop',
    );

    expect(creds).toEqual({ username: 'x-access-token', password: 'ghp_stored123' });
  });

  // Review fix (task П3 M1): a silent catch meant the App could degrade to
  // PAT forever with zero visibility. Now it warns — once, with the
  // canonical repo (never the raw token/secret) — and still returns the
  // correct fallback value.
  it('a failed mint logs a console.warn (no secrets) and still falls back correctly', async () => {
    const db = makeDb();
    saveGithubAppFromManifest(db, manifestConversion());
    setInstallationId(db, 777);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('boom', { status: 500 })),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const creds = await new GithubAppCredentialProvider(db).resolveRepoCredentials(
      'https://github.com/acme/shop',
    );

    // No PAT configured either — the overall result really is undefined,
    // not just the App leg.
    expect(creds).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const message = String(warnSpy.mock.calls[0]?.[0]);
    expect(message).toContain('[github-app]');
    expect(message).toContain('acme/shop');
    // Never the token, a PAT, or key material — only the message text and
    // the (non-secret) canonical repo name.
    expect(message).not.toMatch(/ghp_|ghs_|gho_|BEGIN (RSA )?PRIVATE KEY/);

    warnSpy.mockRestore();
  });

  it('neither App nor PAT configured -> undefined', async () => {
    const db = makeDb();
    const creds = await new GithubAppCredentialProvider(db).resolveRepoCredentials(
      'https://github.com/acme/shop',
    );
    expect(creds).toBeUndefined();
  });
});
