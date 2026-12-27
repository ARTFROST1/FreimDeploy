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

/**
 * Task П7 — deploy notification settings. Routed through the general
 * PUT /api/settings (see ALLOWED_SETTINGS_KEYS in settings.ts) rather than a
 * bespoke endpoint, so GET /api/settings masking and settings.changed audit
 * logging both apply for free — this file only needs to check that the new
 * keys behave like their neighbours (encrypted secrets masked, plain flags
 * echoed) and that POST /notify-test talks to the configured channels.
 */

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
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

type FetchMock = (url: string | URL, init?: RequestInit) => Promise<Response>;

describe('PUT /api/settings — deploy notification keys', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('masks the encrypted secrets on GET, echoes the plain chat id and flags', async () => {
    const db = makeDb();
    const app = makeApp(db);

    const put = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        notify_telegram_token: '123456:AAA-bot-token',
        notify_telegram_chat_id: '-100200300',
        notify_webhook_url: 'https://hooks.example.com/deploys?token=secret',
        notify_on_deploy_success: 'true',
        notify_on_deploy_failed: 'false',
      }),
    });
    expect(put.status).toBe(200);

    const get = await (await app.request('/api/settings')).json();
    expect(get.data.notify_telegram_token).toBe('••••••••');
    expect(get.data.notify_webhook_url).toBe('••••••••');
    // Not a secret — echoed plain, same as admin_domain/server_name.
    expect(get.data.notify_telegram_chat_id).toBe('-100200300');
    expect(get.data.notify_on_deploy_success).toBe('true');
    expect(get.data.notify_on_deploy_failed).toBe('false');
  });

  it('omitted keys are left untouched (partial save)', async () => {
    const db = makeDb();
    const app = makeApp(db);

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notify_telegram_chat_id: '111' }),
    });
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ server_name: 'srv' }),
    });

    const get = await (await app.request('/api/settings')).json();
    expect(get.data.notify_telegram_chat_id).toBe('111');
  });
});

describe('POST /api/settings/notify-test', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('400s when no channel is configured', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const res = await app.request('/api/settings/notify-test', { method: 'POST' });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('NOT_CONFIGURED');
  });

  it('sends to both channels when both are configured and reports each result', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const fetchImpl = vi.fn<FetchMock>(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        notify_telegram_token: '123456:AAA',
        notify_telegram_chat_id: '999',
        notify_webhook_url: 'https://hooks.example.com/deploys',
      }),
    });

    const res = await app.request('/api/settings/notify-test', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ telegram: true, webhook: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('only exercises the configured channel(s), leaving the other null', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const fetchImpl = vi.fn<FetchMock>(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notify_webhook_url: 'https://hooks.example.com/deploys' }),
    });

    const res = await app.request('/api/settings/notify-test', { method: 'POST' });
    const body = await res.json();
    expect(body.data).toEqual({ telegram: null, webhook: true });
  });

  it('reports false (not an error) when a configured channel fails to deliver', async () => {
    const db = makeDb();
    const app = makeApp(db);
    vi.stubGlobal(
      'fetch',
      vi.fn<FetchMock>(async () => new Response('bad request', { status: 400 })),
    );

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notify_telegram_token: '123456:AAA', notify_telegram_chat_id: '999' }),
    });

    const res = await app.request('/api/settings/notify-test', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ telegram: false, webhook: null });
  });

  it('requires manage_settings — an operator is rejected', async () => {
    const db = makeDb();
    const app = new Hono<{ Variables: { db: DbClient } }>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      await next();
    });
    app.use('*', withUser({ role: 'operator' }));
    app.route('/api/settings', settingsRouter);

    const res = await app.request('/api/settings/notify-test', { method: 'POST' });
    expect(res.status).toBe(403);
  });
});
