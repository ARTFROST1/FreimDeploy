/**
 * ROADMAP §8.0 — адрес вебхука GitHub App вслед за доменом панели.
 *
 * Разбираемый инцидент: 203.31.40.195, панель переехала с
 * `frostdeploy.freim.work` на `panel.freim.work`, а App продолжал слать пуши
 * на старое имя. Его уже не было в конфиге Caddy — доставки обрывались на TLS
 * и не оставляли в журнале панели ни строки. Восемь проваленных доставок за
 * три дня, нашлось только через `GET /app/hook/deliveries`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import {
  saveGithubAppFromManifest,
  syncGithubAppWebhookUrl,
  githubAppWebhookUrl,
  GITHUB_APP_WEBHOOK_PATH,
  buildAppManifest,
} from '../github-app-service.js';
import { reconcileGithubAppWebhook } from '../github-app-webhook-sync.js';
import { setSetting } from '../settings-service.js';
import { listAudit } from '../audit-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const { privateKey: TEST_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const OLD = 'https://frostdeploy.freim.work/api/webhooks/github-app';
const NEW = 'https://panel.freim.work/api/webhooks/github-app';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function installApp(db: DbClient) {
  saveGithubAppFromManifest(db, {
    id: 4850060,
    slug: 'freimdeploy-f0ce0e06',
    html_url: 'https://github.com/apps/freimdeploy-f0ce0e06',
    client_id: 'Iv23.client',
    client_secret: 'client-secret',
    webhook_secret: 'webhook-secret',
    pem: TEST_PEM,
  });
}

interface Call {
  method: string;
  url: string;
  body: unknown;
  auth: string | null;
}

/** Подменный GitHub: отдаёт текущий адрес вебхука и записывает все запросы. */
function fakeGithub(opts: { currentUrl?: string; getStatus?: number; patchStatus?: number } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      const headers = new Headers(init.headers);
      calls.push({
        method,
        url: String(url),
        body: init.body ? JSON.parse(String(init.body)) : null,
        auth: headers.get('Authorization'),
      });
      if (method === 'GET') {
        return new Response(
          JSON.stringify({ url: opts.currentUrl ?? OLD, content_type: 'json', secret: '********' }),
          { status: opts.getStatus ?? 200 },
        );
      }
      return new Response(JSON.stringify({ url: NEW, secret: '********' }), {
        status: opts.patchStatus ?? 200,
      });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('путь вебхука — один на манифест и на сверку', () => {
  it('манифест нового App и сверка адреса смотрят в один и тот же маршрут', () => {
    const manifest = buildAppManifest('https://panel.freim.work') as {
      hook_attributes: { url: string };
    };
    expect(manifest.hook_attributes.url).toBe(githubAppWebhookUrl('panel.freim.work'));
    expect(GITHUB_APP_WEBHOOK_PATH).toBe('/api/webhooks/github-app');
  });
});

describe('syncGithubAppWebhookUrl', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
  });

  it('App не создан — сверять нечего, в GitHub не ходим', async () => {
    const calls = fakeGithub();
    const out = await syncGithubAppWebhookUrl(db, {
      panelDomain: 'panel.freim.work',
      mtlsActive: false,
    });
    expect(out).toEqual({ status: 'not-configured' });
    expect(calls).toHaveLength(0);
  });

  it('у панели нет домена — вести вебхук некуда, в GitHub не ходим', async () => {
    installApp(db);
    const calls = fakeGithub();
    const out = await syncGithubAppWebhookUrl(db, { panelDomain: null, mtlsActive: false });
    expect(out).toEqual({ status: 'no-domain' });
    expect(calls).toHaveLength(0);
  });

  it('адрес уже верный — только читаем, ничего не меняем', async () => {
    installApp(db);
    const calls = fakeGithub({ currentUrl: NEW });
    const out = await syncGithubAppWebhookUrl(db, {
      panelDomain: 'panel.freim.work',
      mtlsActive: false,
    });
    expect(out).toEqual({ status: 'unchanged', url: NEW, mtlsBlocked: false });
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('адрес устарел — переводит вебхук на текущий домен панели (случай 203.31.40.195)', async () => {
    installApp(db);
    const calls = fakeGithub({ currentUrl: OLD });
    const out = await syncGithubAppWebhookUrl(db, {
      panelDomain: 'panel.freim.work',
      mtlsActive: false,
    });

    expect(out).toEqual({ status: 'updated', from: OLD, to: NEW, mtlsBlocked: false });
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.url).toBe('https://api.github.com/app/hook/config');
  });

  it('меняет ТОЛЬКО url: секрет не трогается, иначе перестанет сходиться подпись', async () => {
    installApp(db);
    const calls = fakeGithub({ currentUrl: OLD });
    await syncGithubAppWebhookUrl(db, { panelDomain: 'panel.freim.work', mtlsActive: false });

    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ url: NEW });
  });

  it('запросы подписаны JWT самого App, а не PAT и не токеном установки', async () => {
    installApp(db);
    const calls = fakeGithub({ currentUrl: OLD });
    await syncGithubAppWebhookUrl(db, { panelDomain: 'panel.freim.work', mtlsActive: false });

    for (const call of calls) {
      expect(call.auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    }
  });

  it('GitHub отказал в чтении — failed с адресом для ручной правки, PATCH не отправляется', async () => {
    installApp(db);
    const calls = fakeGithub({ getStatus: 401 });
    const out = await syncGithubAppWebhookUrl(db, {
      panelDomain: 'panel.freim.work',
      mtlsActive: false,
    });

    expect(out).toMatchObject({ status: 'failed', to: NEW });
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('GitHub отказал в правке — failed, а не мнимый успех', async () => {
    installApp(db);
    fakeGithub({ currentUrl: OLD, patchStatus: 422 });
    const out = await syncGithubAppWebhookUrl(db, {
      panelDomain: 'panel.freim.work',
      mtlsActive: false,
    });
    expect(out).toMatchObject({ status: 'failed', to: NEW });
  });

  it('сеть легла — не бросает, отдаёт failed', async () => {
    installApp(db);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNRESET');
      }),
    );
    await expect(
      syncGithubAppWebhookUrl(db, { panelDomain: 'panel.freim.work', mtlsActive: false }),
    ).resolves.toMatchObject({ status: 'failed', to: NEW, error: 'ECONNRESET' });
  });

  it('при включённом mTLS панели честно помечает, что доставка всё равно не пройдёт', async () => {
    installApp(db);
    fakeGithub({ currentUrl: OLD });
    const out = await syncGithubAppWebhookUrl(db, {
      panelDomain: 'panel.freim.work',
      mtlsActive: true,
    });
    expect(out).toMatchObject({ status: 'updated', mtlsBlocked: true });
  });
});

describe('reconcileGithubAppWebhook', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('берёт домен у того же источника, что и маршрут панели в Caddy', async () => {
    installApp(db);
    setSetting(db, 'platform_domain', 'freim.work');
    setSetting(db, 'admin_domain', 'panel.freim.work');
    const calls = fakeGithub({ currentUrl: OLD });

    const out = await reconcileGithubAppWebhook(db, 'startup');

    expect(out).toMatchObject({ status: 'updated', to: NEW });
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ url: NEW });
  });

  it('перевод вебхука оставляет след в аудите с обоими адресами и актором', async () => {
    installApp(db);
    setSetting(db, 'admin_domain', 'panel.freim.work');
    fakeGithub({ currentUrl: OLD });

    await reconcileGithubAppWebhook(db, 'domain-change', {
      userId: null,
      username: 'owner',
      ip: '10.0.0.1',
    });

    const entries = listAudit(db, { event: 'github_app.webhook_updated' });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ username: 'owner', ip: '10.0.0.1' });
    expect(entries[0]!.details).toMatchObject({ from: OLD, to: NEW, via: 'domain-change' });
  });

  it('при старте актор — system', async () => {
    installApp(db);
    setSetting(db, 'admin_domain', 'panel.freim.work');
    fakeGithub({ currentUrl: OLD });

    await reconcileGithubAppWebhook(db, 'startup');

    expect(listAudit(db, { event: 'github_app.webhook_updated' })[0]).toMatchObject({
      username: 'system',
    });
  });

  it('ничего не поменялось или не вышло — в аудите пусто', async () => {
    installApp(db);
    setSetting(db, 'admin_domain', 'panel.freim.work');

    fakeGithub({ currentUrl: NEW });
    await reconcileGithubAppWebhook(db, 'startup');
    fakeGithub({ getStatus: 500 });
    await reconcileGithubAppWebhook(db, 'startup');

    expect(listAudit(db, { event: 'github_app.webhook_updated' })).toHaveLength(0);
  });
});
