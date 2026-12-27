/**
 * POST /api/projects/:id/dns-verify — чей IP считается правильным (DOM-F5).
 *
 * Проверка готовности домена сравнивала A-запись с публичным адресом ХОСТА
 * ПАНЕЛИ (`getServerIp`). На установке из одного сервера это одно и то же, и
 * промах был невидим. На парке — нет: домен проекта, живущего на втором
 * сервере, обязан указывать на ВТОРОЙ сервер, а панель требовала свой адрес и
 * вечно отвечала «DNS ведёт не сюда».
 *
 * Гасло при этом всё: сертификат и живой ответ по HTTPS проверяются ТОЛЬКО
 * после зелёного DNS, так что правильно настроенный домен выглядел сломанным
 * навсегда. Поймано живьём 2026-09-05 (DOM-3, проект `ms2-db` на 157):
 * «Указывает на 157.228.135.39, а нужно на 148.253.209.181».
 *
 * Соседний `GET /:id/dns-records` при этом уже брал IP сервера ПРОЕКТА — то
 * есть панель печатала владельцу верную запись и тут же отвергала её же.
 * Поэтому тест держит ОБА эндпоинта разом: расхождение и было дефектом.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects } from '@fd/db';
import type { DbClient } from '@fd/db';
import { setSetting } from '../../services/settings-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const PANEL_IP = '148.253.209.181';
const REMOTE_IP = '157.228.135.39';

vi.mock('../../services/caddy-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../services/caddy-service.js')>(
    '../../services/caddy-service.js',
  );
  return { ...actual, applyServerCaddyConfig: vi.fn(async () => {}) };
});
vi.mock('../../services/proxy-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../services/proxy-service.js')>(
    '../../services/proxy-service.js',
  );
  return {
    ...actual,
    // Панель спрашивает свой адрес у ifconfig.me — в тесте он фиксирован.
    getServerIp: vi.fn(async () => PANEL_IP),
    // Резолвер отвечает так, как отвечает настоящий DNS для домена проекта на
    // втором сервере: запись УЖЕ верная.
    checkDomainReadiness: vi.fn(async (domain: string, expectedIp: string) => ({
      dns: {
        state: REMOTE_IP === expectedIp ? 'ok' : 'mismatch',
        actualIp: REMOTE_IP,
        expectedIp,
      },
      certificate: { state: 'pending' },
      site: { state: 'pending' },
    })),
  };
});

const { createProjectsRouter } = await import('../projects.js');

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
  db.insert(servers)
    .values({
      id: 'remote',
      name: 'stand-157',
      host: REMOTE_IP,
      isLocal: false,
      status: 'online',
      publicIp: REMOTE_IP,
      platformDomain: 'freim.work',
    })
    .run();
  // Проект живёт на ВТОРОМ сервере — весь смысл теста в этом.
  db.insert(projects)
    .values({
      id: 'p1',
      name: 'shop',
      serverId: 'remote',
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      baseDir: '/srv/frostdeploy/shop',
      serviceName: 'fd-shop',
      status: 'active',
    })
    .run();
  return db;
}

describe('проверка домена сверяется с IP сервера ПРОЕКТА (DOM-F5)', () => {
  let db: DbClient;
  let app: Hono<{ Variables: { db: DbClient } }>;

  beforeEach(async () => {
    db = makeDb();
    setSetting(db, 'platform_domain', 'sfotk-ai.ru');
    app = makeApp(db);
    const res = await app.request('/api/projects/p1/domain', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'dom2.t.sfotk-ai.online' }),
    });
    expect(res.status).toBe(200);
  });

  it('домен, указывающий на сервер проекта, признаётся верным', async () => {
    const res = await app.request('/api/projects/p1/dns-verify?domain=dom2.t.sfotk-ai.online', {
      method: 'POST',
    });
    const json = (await res.json()) as {
      data: { verified: boolean; expectedIp: string; actualIp: string };
    };

    expect(json.data.expectedIp).toBe(REMOTE_IP);
    expect(json.data.expectedIp).not.toBe(PANEL_IP);
    expect(json.data.verified).toBe(true);
  });

  /**
   * Вторая половина: панель ПЕЧАТАЕТ запись и она же её ПРОВЕРЯЕТ. Разойдись
   * эти два ответа — владелец заводит ровно то, что ему показали, и получает
   * отказ. Именно так дефект и выглядел на живом стенде.
   */
  it('печатаемая запись и проверяемый адрес — один и тот же IP', async () => {
    const recordsRes = await app.request(
      '/api/projects/p1/dns-records?domain=dom2.t.sfotk-ai.online',
    );
    const records = (await recordsRes.json()) as {
      data: { serverIp: string; records: Array<{ value: string }> };
    };
    const verifyRes = await app.request(
      '/api/projects/p1/dns-verify?domain=dom2.t.sfotk-ai.online',
      { method: 'POST' },
    );
    const verify = (await verifyRes.json()) as { data: { expectedIp: string } };

    expect(records.data.serverIp).toBe(REMOTE_IP);
    expect(records.data.records[0]!.value).toBe(REMOTE_IP);
    expect(verify.data.expectedIp).toBe(records.data.serverIp);
  });
});
