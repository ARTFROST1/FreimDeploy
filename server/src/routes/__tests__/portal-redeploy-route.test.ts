import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects } from '@fd/db';
import type { DbClient } from '@fd/db';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

// The portal key check is exercised by middleware/__tests__/portal-auth.test.ts;
// here it only stands between the test and the route under test.
vi.mock('../../middleware/portal-auth.js', () => ({
  portalAuthMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
}));

const { createPortalRouter } = await import('../portal.js');
const gitService = await import('../../services/git-service.js');
const settingsService = await import('../../services/settings-service.js');
const githubAppService = await import('../../services/github-app-service.js');

const REPO = 'https://github.com/acme/demo';
const APP_TOKEN = 'ghs_installation_token';
const STALE_PAT = 'ghp_stale_and_bogus';

function fakeRuntime() {
  return {
    bus: { subscribe: () => () => {}, emit: () => {} },
    controller: { wake: () => {} },
  } as never;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  db.insert(projects)
    .values({
      id: 'proj-1',
      serverId: 'local',
      name: 'demo',
      repoUrl: REPO,
      branch: 'main',
      framework: 'static',
      kind: 'static',
      baseDir: '/srv/frostdeploy/demo',
      serviceName: 'demo',
    })
    .run();
  return db;
}

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.route('/api/portal', createPortalRouter(fakeRuntime()));
  return app;
}

describe('POST /api/portal/projects/:id/redeploy', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    vi.restoreAllMocks();
    db = makeDb();
    app = makeApp(db);
    // A GitHub App installed on every repo, plus a stale PAT that must never
    // be the thing that reaches GitHub (QA F-7 — the CMS-portal redeploy went
    // PAT-only and broke on exactly this configuration).
    vi.spyOn(githubAppService, 'getGithubApp').mockReturnValue({ installationId: 7 } as never);
    // §4.3: креды резолвятся через `resolveInstallationRepo` — предикат
    // «видит ли установка репозиторий» развёрнут в поиск самой строки, чтобы
    // попутно запомнить её числовой id. Мокать надо то, что код зовёт.
    vi.spyOn(githubAppService, 'resolveInstallationRepo').mockResolvedValue({
      id: 4242,
      fullName: 'acme/repo',
      private: false,
      defaultBranch: 'main',
    });
    vi.spyOn(githubAppService, 'getInstallationToken').mockResolvedValue(APP_TOKEN);
    vi.spyOn(settingsService, 'getGithubPat').mockReturnValue(STALE_PAT);
  });

  it('resolves the latest commit with the App installation token', async () => {
    const getCommits = vi
      .spyOn(gitService, 'getCommits')
      .mockResolvedValue([
        { sha: 'abc123', message: 'publish', author: 'cms', date: '2026-08-28' },
      ]);

    const res = await app.request('/api/portal/projects/proj-1/redeploy', { method: 'POST' });

    expect(res.status).toBe(200);
    // CMS-F31: и МИМО кэша — публикация из портала обязана деплоить HEAD,
    // а не то, что getCommits положил в кэш минуту назад.
    expect(getCommits).toHaveBeenCalledWith(REPO, 'main', APP_TOKEN, { skipCache: true });
  });

  // F-11: a GitHub auth failure used to come back as a 400 carrying the raw
  // upstream English text, which the portal showed as a generic failure.
  it('reports a GitHub auth failure as a 502 GITHUB_AUTH, not a 400', async () => {
    vi.spyOn(gitService, 'getCommits').mockRejectedValue(
      new gitService.GitHubAuthError(401, 'GitHub API error: 401 Unauthorized'),
    );

    const res = await app.request('/api/portal/projects/proj-1/redeploy', { method: 'POST' });

    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error.code).toBe('GITHUB_AUTH');
    // A CMS client is a lower-trust principal than the owner: it learns that
    // GitHub refused, never where the panel keeps its credentials.
    expect(body.error.message).not.toMatch(/Personal Access Token|Настройк/);
    expect(body.error.message).not.toContain(STALE_PAT);
  });

  it('still reports an empty repository as a 400', async () => {
    vi.spyOn(gitService, 'getCommits').mockResolvedValue([]);

    const res = await app.request('/api/portal/projects/proj-1/redeploy', { method: 'POST' });

    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('BAD_REQUEST');
  });
});
