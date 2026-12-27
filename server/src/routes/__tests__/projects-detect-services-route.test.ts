import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import type { DetectedService } from '@fd/shared';
import { setEncryptedSetting } from '../../services/settings-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

// The route just wires request -> detectProjectServices -> response; the
// clone/scan mechanics are covered directly by detector-service.test.ts.
// Stubbing the function here keeps this test from shelling out to `git`.
const detectProjectServicesMock =
  vi.fn<(repoUrl: string, branch?: string, pat?: string) => DetectedService[]>();

vi.mock('../../services/detector-service.js', async () => {
  const actual = await vi.importActual<object>('../../services/detector-service.js');
  return {
    ...actual,
    detectProjectServices: (...args: [string, string?, string?]) =>
      detectProjectServicesMock(...args),
  };
});

const { createProjectsRouter } = await import('../projects.js');

/** Enough of WorkerRuntime for this route: nothing deploy-related is exercised. */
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

describe('POST /api/projects/detect-services', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    detectProjectServicesMock.mockReset();
    db = makeDb();
    app = makeApp(db);
  });

  it('returns the detected services for a valid repo_url', async () => {
    const fno: DetectedService[] = [
      {
        name: 'website',
        runtime: 'static',
        role: 'web',
        rootDir: 'website',
        buildCmd: 'npm run build',
        startCmd: null,
        outputDir: 'dist',
        framework: 'astro-static',
      },
      {
        name: 'telegram-bot',
        runtime: 'python',
        role: 'worker',
        rootDir: 'telegram-bot',
        buildCmd: null,
        startCmd: '.venv/bin/python bot.py',
        outputDir: null,
      },
    ];
    detectProjectServicesMock.mockReturnValue(fno);

    const res = await app.request('/api/projects/detect-services', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo_url: 'https://github.com/acme/fno', branch: 'main' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toEqual({ services: fno });
    expect(detectProjectServicesMock).toHaveBeenCalledWith(
      'https://github.com/acme/fno',
      'main',
      undefined,
    );
  });

  it('passes the stored GitHub PAT through when one is configured', async () => {
    setEncryptedSetting(db, 'github_pat', 'ghp_secret');
    detectProjectServicesMock.mockReturnValue([]);

    const res = await app.request('/api/projects/detect-services', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo_url: 'https://github.com/acme/private-repo' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ services: [] });
    expect(detectProjectServicesMock).toHaveBeenCalledWith(
      'https://github.com/acme/private-repo',
      undefined,
      'ghp_secret',
    );
  });

  it('400s when repo_url is missing', async () => {
    const res = await app.request('/api/projects/detect-services', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(detectProjectServicesMock).not.toHaveBeenCalled();
  });
});
