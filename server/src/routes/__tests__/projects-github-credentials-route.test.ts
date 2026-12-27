import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

// QA F-7 (BLOCKER): task П3 wired `GithubAppCredentialProvider` into the deploy
// pipeline's clone ONLY. Every other GitHub call in this router read the PAT
// through `getGithubPat`, so on a live install with a working App installed on
// all 70 repos, replacing the PAT with a bogus value instantly broke commit
// lists, branch lists and framework detection while deploys kept working.
//
// These tests pin the wiring itself: every route hands GitHub whatever
// `resolveGithubToken` resolved (here: the App's installation token), never a
// value read straight out of settings.
const detectFrameworkMock = vi.fn();
const detectProjectServicesMock = vi.fn();

vi.mock('../../services/detector-service.js', async () => {
  const actual = await vi.importActual<object>('../../services/detector-service.js');
  return {
    ...actual,
    detectFramework: (...args: unknown[]) => detectFrameworkMock(...args),
    detectProjectServices: (...args: unknown[]) => detectProjectServicesMock(...args),
  };
});

const { createProjectsRouter } = await import('../projects.js');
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

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/projects', createProjectsRouter(fakeRuntime()));
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  return db;
}

async function seedProject(app: ReturnType<typeof makeApp>): Promise<string> {
  detectFrameworkMock.mockResolvedValue({
    framework: 'static',
    buildCmd: '',
    startCmd: null,
    outputDir: 'dist',
    source: 'detected',
  });
  const res = await app.request('/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      repoUrl: REPO,
      branch: 'main',
      name: 'demo',
      skipInitialDeploy: true,
    }),
  });
  return (await res.json()).data.id;
}

/** An App that is configured, installed, and can see every repo. */
function installAppOnEveryRepo() {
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
  // The stored PAT is deliberately garbage: nothing may reach GitHub with it.
  vi.spyOn(settingsService, 'getGithubPat').mockReturnValue(STALE_PAT);
}

describe('projects router — GitHub calls authenticate through the App, not the raw PAT', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    vi.restoreAllMocks();
    detectFrameworkMock.mockReset();
    detectProjectServicesMock.mockReset();
    db = makeDb();
    app = makeApp(db);
    installAppOnEveryRepo();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('POST /detect passes the installation token to detectFramework', async () => {
    detectFrameworkMock.mockResolvedValue({
      framework: 'astro',
      buildCmd: 'npm run build',
      startCmd: null,
      outputDir: 'dist',
      source: 'detected',
    });

    const res = await app.request('/api/projects/detect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo_url: REPO, branch: 'main' }),
    });

    expect(res.status).toBe(200);
    expect(detectFrameworkMock).toHaveBeenCalledWith(REPO, 'main', APP_TOKEN, undefined);
  });

  it('POST /detect-services passes the installation token to detectProjectServices', async () => {
    detectProjectServicesMock.mockResolvedValue([]);

    const res = await app.request('/api/projects/detect-services', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo_url: REPO, branch: 'main' }),
    });

    expect(res.status).toBe(200);
    expect(detectProjectServicesMock).toHaveBeenCalledWith(REPO, 'main', APP_TOKEN);
  });

  it('GET /branches passes the installation token to getBranches', async () => {
    const getBranches = vi
      .spyOn(gitService, 'getBranches')
      .mockResolvedValue({ defaultBranch: 'main', branches: ['main'] });

    const res = await app.request(`/api/projects/branches?repo_url=${encodeURIComponent(REPO)}`);

    expect(res.status).toBe(200);
    expect(getBranches).toHaveBeenCalledWith(REPO, APP_TOKEN);
  });

  it('GET /:id/commits passes the installation token to getCommits', async () => {
    const id = await seedProject(app);
    const getCommits = vi.spyOn(gitService, 'getCommits').mockResolvedValue([]);

    const res = await app.request(`/api/projects/${id}/commits`);

    expect(res.status).toBe(200);
    expect(getCommits).toHaveBeenCalledWith(REPO, 'main', APP_TOKEN);
  });

  it('GET /:id/env/preview reads frostdeploy.json with the installation token', async () => {
    const id = await seedProject(app);
    const fetchMock = vi.fn(
      async (_url: string, _init?: { headers: Record<string, string> }) =>
        new Response('not found', { status: 404 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await app.request(`/api/projects/${id}/env/preview`);
    expect(res.status).toBe(200);

    expect(fetchMock).toHaveBeenCalled();
    const headers = fetchMock.mock.calls[0]![1]!.headers;
    expect(headers['Authorization']).toBe(`Bearer ${APP_TOKEN}`);
    expect(JSON.stringify(headers)).not.toContain(STALE_PAT);
  });

  // F-11: upstream GitHub auth failures must arrive as a labelled 502, not as
  // the panel's generic "нет связи с сервером" (which is what an unhandled
  // 500 — or a 400 carrying a raw English message — produced).
  it('GET /branches turns a GitHub auth failure into a 502 GITHUB_AUTH', async () => {
    vi.spyOn(gitService, 'getBranches').mockRejectedValue(
      new gitService.GitHubAuthError(401, 'GitHub API error: 401 Unauthorized'),
    );

    const res = await app.request(`/api/projects/branches?repo_url=${encodeURIComponent(REPO)}`);

    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error.code).toBe('GITHUB_AUTH');
    expect(body.error.message).toMatch(/GitHub/);
    expect(body.error.message).not.toContain(STALE_PAT);
  });
});
