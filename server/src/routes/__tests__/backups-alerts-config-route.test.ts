import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import { createBackupsRouter } from '../backups.js';
import { getDecryptedSetting } from '../../services/settings-service.js';
import {
  DEADMAN_URL_SETTING_KEY,
  ALERT_WEBHOOK_URL_SETTING_KEY,
} from '../../services/backup-notify.js';

/**
 * Stage 6, task 3 (docs/superpowers/plans/2026-08-15-backups-stage6-verification.md):
 * GET/PUT /api/backups/alerts/config — deadman URL + alert webhook URL,
 * secrets masked on read (same convention as GET/PUT /api/backups/config's
 * S3 access/secret key).
 */

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const MASK = '••••••••';

function fakeRuntime() {
  return {
    controller: { wake: vi.fn() },
    bus: { subscribe: () => () => {}, emit: () => {} },
    deps: {},
  };
}

function makeApp(db: DbClient, runtime: ReturnType<typeof fakeRuntime>) {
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
  app.route('/api/backups', createBackupsRouter(runtime as never));
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

let db: DbClient;
let app: ReturnType<typeof makeApp>;

beforeEach(() => {
  db = makeDb();
  app = makeApp(db, fakeRuntime());
});

async function getConfig() {
  const res = await app.request('/api/backups/alerts/config');
  return (await res.json()) as {
    success: boolean;
    data: { deadmanUrl: string; webhookUrl: string };
  };
}

async function putConfig(body: Record<string, unknown>) {
  return app.request('/api/backups/alerts/config', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('GET /api/backups/alerts/config', () => {
  it('returns empty strings when neither URL is configured', async () => {
    const { data } = await getConfig();
    expect(data.deadmanUrl).toBe('');
    expect(data.webhookUrl).toBe('');
  });

  it('returns the mask (never the real URL) once configured', async () => {
    await putConfig({ deadmanUrl: 'https://hc-ping.com/real-secret-uuid' });
    const { data } = await getConfig();
    expect(data.deadmanUrl).toBe(MASK);
  });
});

describe('PUT /api/backups/alerts/config', () => {
  it('sets the deadman URL, stored encrypted, retrievable via getDecryptedSetting', async () => {
    const res = await putConfig({ deadmanUrl: 'https://hc-ping.com/abc-123' });
    expect(res.status).toBe(200);
    expect(getDecryptedSetting(db, DEADMAN_URL_SETTING_KEY)).toBe('https://hc-ping.com/abc-123');
  });

  it('sets the webhook URL independently of the deadman URL', async () => {
    await putConfig({ webhookUrl: 'https://hooks.example.com/x' });
    expect(getDecryptedSetting(db, ALERT_WEBHOOK_URL_SETTING_KEY)).toBe(
      'https://hooks.example.com/x',
    );
    expect(getDecryptedSetting(db, DEADMAN_URL_SETTING_KEY)).toBeNull();
  });

  it('omitting a field leaves it untouched', async () => {
    await putConfig({ deadmanUrl: 'https://hc-ping.com/abc-123' });
    await putConfig({ webhookUrl: 'https://hooks.example.com/x' });
    expect(getDecryptedSetting(db, DEADMAN_URL_SETTING_KEY)).toBe('https://hc-ping.com/abc-123');
    expect(getDecryptedSetting(db, ALERT_WEBHOOK_URL_SETTING_KEY)).toBe(
      'https://hooks.example.com/x',
    );
  });

  it('sending the mask back leaves the stored value unchanged', async () => {
    await putConfig({ deadmanUrl: 'https://hc-ping.com/abc-123' });
    await putConfig({ deadmanUrl: MASK });
    expect(getDecryptedSetting(db, DEADMAN_URL_SETTING_KEY)).toBe('https://hc-ping.com/abc-123');
  });

  it('sending an empty string clears the setting', async () => {
    await putConfig({ deadmanUrl: 'https://hc-ping.com/abc-123' });
    await putConfig({ deadmanUrl: '' });
    expect(getDecryptedSetting(db, DEADMAN_URL_SETTING_KEY)).toBeNull();
  });

  it('rejects a non-URL, non-mask, non-empty value', async () => {
    const res = await putConfig({ deadmanUrl: 'not-a-url' });
    expect(res.status).toBe(400);
  });

  it('reports configured:true/false accurately in the response', async () => {
    const res = await putConfig({ deadmanUrl: 'https://hc-ping.com/abc-123' });
    const body = (await res.json()) as {
      data: { deadmanConfigured: boolean; webhookConfigured: boolean };
    };
    expect(body.data.deadmanConfigured).toBe(true);
    expect(body.data.webhookConfigured).toBe(false);
  });
});

// ── POST /alerts/test ────────────────────────────────────────────────────────
//
// Настроить канал оповещений и не проверить его — то же, что не настроить:
// работает ли URL, выяснялось бы в момент настоящей аварии. Живая проверка
// 2026-08-21 гоняла эту цепочку через SSH и локальный приёмник — владельцу
// так нельзя, поэтому проверка стала кнопкой.

import { setEncryptedSetting } from '../../services/settings-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

describe('POST /api/backups/alerts/test', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;
  const calls: string[] = [];

  beforeEach(() => {
    calls.length = 0;
    db = makeDb();
    app = makeApp(db, fakeRuntime());
    // Обе отправки идут через глобальный fetch (pingDeadman/sendAlertWebhook
    // берут его по умолчанию), поэтому перехватываем именно его.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(String(url));
        return new Response('OK', { status: 200 });
      }),
    );
  });

  it('без единого настроенного канала — 400, а не «успешно отправлено в никуда»', async () => {
    const res = await app.request('/api/backups/alerts/test', { method: 'POST' });
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('шлёт в ОБА настроенных канала и сообщает исход по каждому', async () => {
    setEncryptedSetting(db, DEADMAN_URL_SETTING_KEY, 'https://hc.example/ping/abc');
    setEncryptedSetting(db, ALERT_WEBHOOK_URL_SETTING_KEY, 'https://hooks.example/webhook');

    const res = await app.request('/api/backups/alerts/test', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { deadman: boolean | null; webhook: boolean | null };
    };
    expect(body.data).toEqual({ deadman: true, webhook: true });
    expect(calls).toEqual(['https://hc.example/ping/abc', 'https://hooks.example/webhook']);
  });

  it('ненастроенный канал отличим от недоставленного: null против false', async () => {
    // Только вебхук, и он отвечает 500 — владелец должен увидеть «✗», а про
    // дедман — что его просто нет, а не что он «сработал».
    setEncryptedSetting(db, ALERT_WEBHOOK_URL_SETTING_KEY, 'https://hooks.example/webhook');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('boom', { status: 500 })),
    );

    const res = await app.request('/api/backups/alerts/test', { method: 'POST' });
    const body = (await res.json()) as {
      data: { deadman: boolean | null; webhook: boolean | null };
    };
    expect(body.data).toEqual({ deadman: null, webhook: false });
  });
});
