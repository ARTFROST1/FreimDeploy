import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

// Task 4: honest detection failures. The route just wires
// detectFramework/detectProjectServices -> classifyDetectError -> a 4xx
// envelope; the classification itself is covered by
// detect-error-classification.test.ts. This suite proves the ROUTE
// behavior: a classified failure never falls through to the global
// errorHandler's bare 500, and never comes back as a bare 401/403 (which
// would trip the UI api client's SESSION_EXPIRED redirect logic).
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
const { GithubApiError } = await import('../../services/git-service.js');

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

async function postDetect(app: ReturnType<typeof makeApp>) {
  return app.request('/api/projects/detect', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo_url: 'https://github.com/acme/repo', branch: 'main' }),
  });
}

describe('POST /api/projects/detect — classified failures', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    detectFrameworkMock.mockReset();
    detectProjectServicesMock.mockReset();
    db = makeDb();
    app = makeApp(db);
  });

  it('a 401 GithubApiError becomes 422 DETECT_AUTH, never a bare 401', async () => {
    detectFrameworkMock.mockRejectedValue(
      new GithubApiError('GitHub API error: 401 Unauthorized', 401),
    );

    const res = await postDetect(app);
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('DETECT_AUTH');
  });

  it('a 403 GithubApiError becomes 422 DETECT_AUTH, never a bare 403', async () => {
    detectFrameworkMock.mockRejectedValue(
      new GithubApiError('GitHub API error: 403 Forbidden', 403),
    );

    const res = await postDetect(app);
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.error.code).toBe('DETECT_AUTH');
  });

  it('a 404 GithubApiError becomes 422 DETECT_NOT_FOUND', async () => {
    detectFrameworkMock.mockRejectedValue(
      new GithubApiError('GitHub API error: 404 Not Found', 404),
    );

    const res = await postDetect(app);
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.error.code).toBe('DETECT_NOT_FOUND');
  });

  // Plan checklist item: a timeout must not produce an auth-flavoured
  // message. Asserted at the route level too, not just the classifier unit
  // test, since this is the behavior the wizard actually observes.
  it('a timeout becomes 422 DETECT_TIMEOUT whose message never mentions the token', async () => {
    detectFrameworkMock.mockRejectedValue(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    );

    const res = await postDetect(app);
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.error.code).toBe('DETECT_TIMEOUT');
    expect(body.error.code).not.toBe('DETECT_AUTH');
    expect(body.error.message).not.toMatch(/токен/i);
  });

  it('an unclassified throw still comes back as a typed 422 DETECT_FAILED, never an unhandled 500', async () => {
    detectFrameworkMock.mockRejectedValue(new Error('something unexpected'));

    const res = await postDetect(app);
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('DETECT_FAILED');
  });

  it('a successful detect is unaffected by the classification wrapper', async () => {
    detectFrameworkMock.mockResolvedValue({
      framework: 'astro-static',
      buildCmd: 'npm run build',
      startCmd: null,
      outputDir: 'dist',
      rootDir: null,
      sources: {
        framework: 'detected',
        buildCmd: 'detected',
        startCmd: 'detected',
        outputDir: 'detected',
        rootDir: null,
      },
      configWarning: null,
      nothingDetected: false,
    });

    const res = await postDetect(app);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.framework).toBe('astro-static');
  });
});

// Finding I-4: the wizard never sent `root_dir` to /detect, so the server's
// "explicit user rootDir beats frostdeploy.json's rootDir" precedence
// (detector-service.ts's `userRootDir ? 'user' : ...`) was unreachable from
// the UI, and typing a Root directory per the honest "nothing found" hint
// never actually re-scoped detection. This proves the ROUTE wiring only —
// that `root_dir` in the request body reaches `detectFramework` as its
// `rootDir` argument; the precedence logic itself is covered by
// detector-service.test.ts.
describe('POST /api/projects/detect — root_dir wiring (finding I-4)', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    detectFrameworkMock.mockReset();
    detectProjectServicesMock.mockReset();
    db = makeDb();
    app = makeApp(db);
  });

  it('passes root_dir through to detectFramework as its rootDir argument', async () => {
    detectFrameworkMock.mockResolvedValue({
      framework: 'astro-static',
      buildCmd: 'npm run build',
      startCmd: null,
      outputDir: 'dist',
      rootDir: 'apps/web',
      sources: {
        framework: 'detected',
        buildCmd: 'detected',
        startCmd: 'detected',
        outputDir: 'detected',
        rootDir: 'user',
      },
      configWarning: null,
      nothingDetected: false,
    });

    const res = await app.request('/api/projects/detect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repo_url: 'https://github.com/acme/repo',
        branch: 'main',
        root_dir: 'apps/web',
      }),
    });

    expect(res.status).toBe(200);
    // detectFramework(repo_url, branch, pat, rootDir) — 4th positional arg.
    expect(detectFrameworkMock).toHaveBeenCalledWith(
      'https://github.com/acme/repo',
      'main',
      undefined,
      'apps/web',
    );
  });

  it('omitting root_dir passes undefined, not an empty string (empty must never count as user-typed)', async () => {
    detectFrameworkMock.mockResolvedValue({
      framework: 'astro-static',
      buildCmd: 'npm run build',
      startCmd: null,
      outputDir: 'dist',
      rootDir: null,
      sources: {
        framework: 'detected',
        buildCmd: 'detected',
        startCmd: 'detected',
        outputDir: 'detected',
        rootDir: null,
      },
      configWarning: null,
      nothingDetected: false,
    });

    const res = await postDetect(app);

    expect(res.status).toBe(200);
    expect(detectFrameworkMock).toHaveBeenCalledWith(
      'https://github.com/acme/repo',
      'main',
      undefined,
      undefined,
    );
  });
});

describe('POST /api/projects/detect-services — classified failures', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    detectFrameworkMock.mockReset();
    detectProjectServicesMock.mockReset();
    db = makeDb();
    app = makeApp(db);
  });

  it('a 404 GithubApiError becomes 422 DETECT_NOT_FOUND', async () => {
    detectProjectServicesMock.mockRejectedValue(
      new GithubApiError('GitHub API error: 404 Not Found', 404),
    );

    const res = await app.request('/api/projects/detect-services', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo_url: 'https://github.com/acme/repo', branch: 'main' }),
    });

    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.error.code).toBe('DETECT_NOT_FOUND');
  });
});
