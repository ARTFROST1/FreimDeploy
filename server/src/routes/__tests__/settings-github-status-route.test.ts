import { describe, it, expect, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import settingsRouter from '../settings.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  // These settings routes sit behind `requirePermission('manage_settings')`
  // since task П4, and this app mounts the router without the real auth
  // middleware — so the caller has to be put on the context explicitly.
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/settings', settingsRouter);
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

// Regression: the panel never surfaced token expiry — an admin only found out
// their GitHub PAT was dead when the commits list started 502ing. Saving a
// token now validates it right away (PUT /), and GET /github-status exposes
// the cached result cheaply on every load.
describe('PUT /api/settings — validates a freshly saved github_pat', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('saves the token and reports valid:true + the expiry when GitHub accepts it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('{}', {
            status: 200,
            headers: { 'github-authentication-token-expiration': '2026-10-27 12:00:00 UTC' },
          }),
      ),
    );

    const db = makeDb();
    const app = makeApp(db);

    const res = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ github_pat: 'ghp_live' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.githubToken).toEqual({
      valid: true,
      expiresAt: '2026-10-27 12:00:00 UTC',
    });

    const status = await (await app.request('/api/settings/github-status')).json();
    expect(status.data).toEqual({
      configured: true,
      expiresAt: '2026-10-27 12:00:00 UTC',
      valid: true,
      // QA F-7: /github-status answers for BOTH credentials since the GitHub
      // App became a first-class path (see settings-github-pat-route.test.ts).
      pat: { configured: true },
      app: { configured: false, installed: false },
    });
  });

  it('still saves an invalid token but reports valid:false and no expiry', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response('bad credentials', { status: 401, statusText: 'Unauthorized' }),
      ),
    );

    const db = makeDb();
    const app = makeApp(db);

    const res = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ github_pat: 'ghp_dead' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.githubToken).toEqual({ valid: false, expiresAt: null });

    const status = await (await app.request('/api/settings/github-status')).json();
    expect(status.data.configured).toBe(true);
    expect(status.data.valid).toBe(false);
    expect(status.data.expiresAt).toBeNull();
  });

  it('does not touch githubToken/validate anything when github_pat is absent from the body', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const db = makeDb();
    const app = makeApp(db);

    const res = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ server_name: 'my-server' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.githubToken).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('GET /api/settings/github-status', () => {
  it('reports configured:false and nulls when nothing is stored', async () => {
    const db = makeDb();
    const app = makeApp(db);

    const res = await app.request('/api/settings/github-status');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({
      configured: false,
      expiresAt: null,
      valid: null,
      pat: { configured: false },
      app: { configured: false, installed: false },
    });
  });
});
