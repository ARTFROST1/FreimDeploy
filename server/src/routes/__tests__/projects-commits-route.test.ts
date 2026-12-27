import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import * as gitService from '../../services/git-service.js';
import * as settingsService from '../../services/settings-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const { createProjectsRouter } = await import('../projects.js');

/** Enough of WorkerRuntime for these routes: `wake()` is a no-op observer. */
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
  // Task П4: these mount a single router without the real middleware stack, so
  // nothing would put a caller on the context and every `requirePermission`
  // gate would answer 403 — correct fail-closed behaviour, hence the explicit
  // owner here. Role-specific refusals are covered by permissions.test.ts.
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/projects', createProjectsRouter(fakeRuntime()));
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedLocalServer(db: DbClient) {
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
}

async function seedProject(app: Hono<{ Variables: { db: DbClient } }>): Promise<string> {
  const res = await app.request('/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      repoUrl: 'https://github.com/acme/demo',
      branch: 'main',
      name: 'demo',
      skipInitialDeploy: true,
    }),
  });
  const body = await res.json();
  return body.data.id;
}

// Regression: an expired/revoked PAT made getCommits throw a plain Error, and
// this route had no try/catch — the panel saw an unhandled 500 and showed a
// useless "нет связи с сервером" instead of "your token is dead".
describe('GET /api/projects/:id/commits', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(settingsService, 'getGithubPat').mockReturnValue('ghp_stale');
  });

  it('turns a GitHubAuthError into a clean 502 with a GITHUB_AUTH code, not a 500', async () => {
    const db = makeDb();
    seedLocalServer(db);
    const app = makeApp(db);
    const id = await seedProject(app);

    vi.spyOn(gitService, 'getCommits').mockRejectedValue(
      new gitService.GitHubAuthError(401, 'GitHub API error: 401 Unauthorized'),
    );

    const res = await app.request(`/api/projects/${id}/commits`);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('GITHUB_AUTH');
    expect(body.error.message).not.toContain('ghp_stale');
  });

  it('turns any other GitHub failure into a 502 with a GITHUB_ERROR code', async () => {
    const db = makeDb();
    seedLocalServer(db);
    const app = makeApp(db);
    const id = await seedProject(app);

    vi.spyOn(gitService, 'getCommits').mockRejectedValue(
      new Error('GitHub API error: 503 Service Unavailable'),
    );

    const res = await app.request(`/api/projects/${id}/commits`);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('GITHUB_ERROR');
  });

  it('returns commits unaffected when GitHub is happy', async () => {
    const db = makeDb();
    seedLocalServer(db);
    const app = makeApp(db);
    const id = await seedProject(app);

    vi.spyOn(gitService, 'getCommits').mockResolvedValue([
      { sha: 'abc123', message: 'Initial commit', author: 'a', date: '2026-07-24' },
    ]);

    const res = await app.request(`/api/projects/${id}/commits`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].sha).toBe('abc123');
  });
});
