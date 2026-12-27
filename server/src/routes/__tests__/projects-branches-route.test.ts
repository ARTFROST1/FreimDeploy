import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import { createProjectsRouter } from '../projects.js';
import { parseGitHubUrl } from '../../services/git-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

/** Enough of WorkerRuntime for the branches route: nothing is enqueued here. */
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

// Regression: the wizard's "Ветка" field defaulted to 'main' with no way to
// see what branches actually existed, so a repo whose default was 'master'
// (or anything else) 500'd on the first deploy. This endpoint feeds the
// branch picker that replaces the blind free-text default.
describe('GET /api/projects/branches', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    db = drizzle(sqlite, { schema }) as unknown as DbClient;
    migrate(db as never, { migrationsFolder: MIGRATIONS });
    app = makeApp(db);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('400s when repo_url is missing', async () => {
    const res = await app.request('/api/projects/branches');
    expect(res.status).toBe(400);
  });

  it('400s with a clean message for a non-GitHub URL', async () => {
    const res = await app.request(
      `/api/projects/branches?repo_url=${encodeURIComponent('https://gitlab.com/x/y')}`,
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.message).toMatch(/GitHub/i);
  });

  it('400s for a github.com URL with extra path segments', async () => {
    const res = await app.request(
      `/api/projects/branches?repo_url=${encodeURIComponent('https://github.com/x/y/tree/main')}`,
    );
    expect(res.status).toBe(400);
  });

  it('returns defaultBranch + branches for a valid, reachable repo', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === 'https://api.github.com/repos/acme/widgets') {
        return new Response(JSON.stringify({ default_branch: 'develop' }), { status: 200 });
      }
      if (url === 'https://api.github.com/repos/acme/widgets/branches?per_page=100') {
        return new Response(JSON.stringify([{ name: 'develop' }, { name: 'main' }]), {
          status: 200,
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await app.request(
      `/api/projects/branches?repo_url=${encodeURIComponent('https://github.com/acme/widgets')}`,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toEqual({ defaultBranch: 'develop', branches: ['develop', 'main'] });
  });

  it('turns a GitHub 404 (missing or no-access repo) into a clean 404, not a 500', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not found', { status: 404, statusText: 'Not Found' })),
    );

    const res = await app.request(
      `/api/projects/branches?repo_url=${encodeURIComponent('https://github.com/acme/private-repo')}`,
    );
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('never returns an unhandled 500 when GitHub errors out unexpectedly', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('boom', { status: 503, statusText: 'Service Unavailable' })),
    );

    const res = await app.request(
      `/api/projects/branches?repo_url=${encodeURIComponent('https://github.com/acme/widgets')}`,
    );
    expect(res.status).not.toBe(500);
    const body = await res.json();
    expect(body.success).toBe(false);
  });
});

describe('parseGitHubUrl — owner/repo extraction used by the branches route', () => {
  it('parses a plain repo URL', () => {
    expect(parseGitHubUrl('https://github.com/acme/widgets')).toEqual({
      owner: 'acme',
      repo: 'widgets',
    });
  });

  it('strips a trailing .git', () => {
    expect(parseGitHubUrl('https://github.com/acme/widgets.git')).toEqual({
      owner: 'acme',
      repo: 'widgets',
    });
  });

  it('throws on a non-GitHub URL', () => {
    expect(() => parseGitHubUrl('https://gitlab.com/acme/widgets')).toThrow();
  });

  // Regression (finding I-3): the repo-name group used to be `[^/.]+`,
  // stopping at the FIRST dot — a *.github.io repo (a very common GitHub
  // Pages shape) got truncated to just the owner name and 404'd against the
  // real API. The old clone-based detector never hit this because it cloned
  // the URL verbatim; this branch routes detection through parseGitHubUrl.
  it('keeps a dotted repo name intact (GitHub Pages user.github.io repos)', () => {
    expect(parseGitHubUrl('https://github.com/acme/acme.github.io')).toEqual({
      owner: 'acme',
      repo: 'acme.github.io',
    });
  });

  it('strips only the trailing .git even when the repo name itself has dots', () => {
    expect(parseGitHubUrl('https://github.com/acme/acme.github.io.git')).toEqual({
      owner: 'acme',
      repo: 'acme.github.io',
    });
  });

  it('tolerates a trailing slash', () => {
    expect(parseGitHubUrl('https://github.com/acme/widgets/')).toEqual({
      owner: 'acme',
      repo: 'widgets',
    });
  });
});
