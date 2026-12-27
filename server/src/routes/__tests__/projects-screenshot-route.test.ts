import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects, domains, projectScreenshots } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Role } from '@fd/shared';
import { SCREENSHOT_BROWSER_ENV } from '@fd/shared';
import { createProjectsRouter } from '../projects.js';
import type { ScreenshotStatus as ScreenshotStatusDto } from '../../services/screenshot-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

type Env = { Variables: { db: DbClient } };

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function fakeRuntime() {
  return {
    bus: { subscribe: () => () => {}, emit: () => {} },
    controller: { wake: () => {} },
  } as never;
}

function makeApp(db: DbClient, role: Role = 'owner') {
  const app = new Hono<Env>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('*', withUser({ role }));
  app.route('/api/projects', createProjectsRouter(fakeRuntime()));
  return app;
}

function seed(db: DbClient, domain: string | null = 'shop.example.com'): void {
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  db.insert(projects)
    .values({
      id: 'p1',
      name: 'shop',
      serverId: 'local',
      repoUrl: 'https://github.com/acme/shop',
      branch: 'main',
      kind: 'static',
      baseDir: '/srv/frostdeploy/shop',
      serviceName: 'fd-shop',
      status: 'active',
    })
    .run();
  if (domain) {
    db.insert(domains).values({ id: 'd1', projectId: 'p1', domain, isPrimary: true }).run();
  }
}

function storeFrame(db: DbClient): void {
  db.insert(projectScreenshots)
    .values({
      projectId: 'p1',
      bytes: Buffer.from('PNG-BYTES'),
      contentType: 'image/png',
      sourceUrl: 'https://shop.example.com/',
      etag: 'deadbeef',
      byteSize: 9,
      width: 1280,
      height: 800,
    })
    .run();
}

describe('GET /api/projects/:id/screenshot', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    seed(db);
  });

  it('404, пока кадра нет — карточка рисует заглушку', async () => {
    const res = await makeApp(db).request('/api/projects/p1/screenshot');
    expect(res.status).toBe(404);
  });

  it('404 на чужой/несуществующий проект', async () => {
    const res = await makeApp(db).request('/api/projects/nope/screenshot');
    expect(res.status).toBe(404);
  });

  it('отдаёт байты с обезвреживающими заголовками', async () => {
    storeFrame(db);
    const res = await makeApp(db).request('/api/projects/p1/screenshot');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    // Кадр отрисован из ЧУЖОЙ страницы, а отдаётся со своего origin, где живёт
    // сессия владельца: браузеру нельзя дать передумать насчёт типа.
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(res.headers.get('cache-control')).toContain('private');
    expect(res.headers.get('etag')).toBe('"deadbeef"');
    // Размер нужен рамке карточки, чтобы не растянуть старый кадр под новую.
    expect(res.headers.get('x-screenshot-width')).toBe('1280');
    expect(res.headers.get('x-screenshot-height')).toBe('800');
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('PNG-BYTES');
  });

  it('304 по If-None-Match', async () => {
    storeFrame(db);
    const res = await makeApp(db).request('/api/projects/p1/screenshot', {
      headers: { 'if-none-match': '"deadbeef"' },
    });
    expect(res.status).toBe(304);
  });

  it('?v= игнорируется: он сбивает кэш браузера, а не выбирает кадр', async () => {
    storeFrame(db);
    const withV = await makeApp(db).request('/api/projects/p1/screenshot?v=2026-09-04T10:00:00Z');
    expect(withV.status).toBe(200);
    expect(withV.headers.get('etag')).toBe('"deadbeef"');
    // Значение приходит от клиента, а кадр в БД ровно один: любое `v` обязано
    // дать те же байты, иначе параметр стал бы селектором.
    const nonsense = await makeApp(db).request('/api/projects/p1/screenshot?v=../../etc/passwd');
    expect(nonsense.status).toBe(200);
    expect(Buffer.from(await nonsense.arrayBuffer()).toString()).toBe('PNG-BYTES');
  });

  it('оператор кадр видит: право view есть у всех трёх ролей', async () => {
    storeFrame(db);
    const res = await makeApp(db, 'operator').request('/api/projects/p1/screenshot');
    expect(res.status).toBe(200);
  });
});

describe('POST /api/projects/:id/screenshot', () => {
  let db: DbClient;
  const savedEnv = process.env[SCREENSHOT_BROWSER_ENV];

  beforeEach(() => {
    db = makeDb();
    // Съёмка на пути маршрута идёт настоящая. Прибиваем «браузера нет», чтобы
    // тест не зависел от того, стоит ли chromium на машине разработчика или в
    // образе CI.
    process.env[SCREENSHOT_BROWSER_ENV] = '/nonexistent/chrome-for-tests';
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env[SCREENSHOT_BROWSER_ENV];
    else process.env[SCREENSHOT_BROWSER_ENV] = savedEnv;
    delete process.env.FD_SCREENSHOT_JOB_ROOT;
  });

  it('оператору съёмка запрещена: она запускает браузер на хосте панели', async () => {
    // Гейт `manage_projects`, а не `deploy` — из двух правдоподобных прав
    // выбрано строгое (инвариант 11 карты безопасности).
    seed(db);
    const res = await makeApp(db, 'operator').request('/api/projects/p1/screenshot', {
      method: 'POST',
    });
    expect(res.status).toBe(403);
  });

  it('без браузера — 200 с supported:false, а не 500', async () => {
    // «Браузера нет» — это состояние УСТАНОВКИ, а не ошибка сервера: браузер
    // сознательно не поехал в тарбол. Панели нужен один путь разбора ответа.
    seed(db);
    const res = await makeApp(db).request('/api/projects/p1/screenshot', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: ScreenshotStatusDto };
    expect(body.success).toBe(true);
    expect(body.data.supported).toBe(false);
    expect(body.data.capturedAt).toBeNull();
  });

  it('провал, которому негде лечь в БД, всё равно виден в ответе', async () => {
    // Строки без кадра не бывает (`bytes` NOT NULL), поэтому ПЕРВЫЙ провал
    // сервер подставляет в ответ сам — иначе панель показала бы пустое
    // состояние там, где съёмка только что явно не удалась.
    seed(db);
    const res = await makeApp(db).request('/api/projects/p1/screenshot', { method: 'POST' });
    const body = (await res.json()) as { data: ScreenshotStatusDto };
    expect(body.data.failedAt).not.toBeNull();
    expect(body.data.failure).toBeTruthy();
    expect(db.select().from(projectScreenshots).all()).toHaveLength(0);
  });

  it('без домена — тоже состояние, с внятной причиной', async () => {
    seed(db, null);
    const res = await makeApp(db).request('/api/projects/p1/screenshot', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: ScreenshotStatusDto };
    expect(body.data.failure).toContain('домен');
  });

  it('404 на несуществующий проект', async () => {
    seed(db);
    const res = await makeApp(db).request('/api/projects/nope/screenshot', { method: 'POST' });
    expect(res.status).toBe(404);
  });

  it('неудачная съёмка не создаёт строку без кадра', async () => {
    seed(db);
    await makeApp(db).request('/api/projects/p1/screenshot', { method: 'POST' });
    expect(db.select().from(projectScreenshots).all()).toHaveLength(0);
  });
});

describe('GET /api/projects/:id/screenshot/status', () => {
  let db: DbClient;
  const savedEnv = process.env[SCREENSHOT_BROWSER_ENV];

  beforeEach(() => {
    db = makeDb();
    seed(db);
    process.env[SCREENSHOT_BROWSER_ENV] = '/nonexistent/chrome-for-tests';
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env[SCREENSHOT_BROWSER_ENV];
    else process.env[SCREENSHOT_BROWSER_ENV] = savedEnv;
    delete process.env.FD_SCREENSHOT_JOB_ROOT;
  });

  it('различает «кадра ещё нет» и «снимать нечем» — байтовый 404 их путает', async () => {
    const res = await makeApp(db).request('/api/projects/p1/screenshot/status');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: ScreenshotStatusDto };
    expect(body.data).toEqual({
      capturedAt: null,
      width: null,
      height: null,
      failedAt: null,
      failure: null,
      supported: false,
    });
  });

  it('отдаёт строку БД без байтов', async () => {
    storeFrame(db);
    const res = await makeApp(db).request('/api/projects/p1/screenshot/status');
    const body = (await res.json()) as { data: ScreenshotStatusDto & { bytes?: unknown } };
    expect(body.data.capturedAt).toBeTruthy();
    expect(body.data.width).toBe(1280);
    expect(body.data.height).toBe(800);
    // Байты сюда не просачиваются: их грузит <img>, а тащить сотни килобайт
    // в JSON статуса — это тот же кадр, только дороже.
    expect(body.data.bytes).toBeUndefined();
  });

  it('supported считается по ХОСТУ, а не по строке БД', async () => {
    // «Снимать есть чем» — это ДВА условия: браузер И развёрнутый съёмщик
    // (юзер, юнит, каталоги обмена). Системный chromium мог поставить админ
    // руками, ни разу не выполнив `fd-screenshot-setup --install`, — и кнопка
    // съёмки тогда всегда падала бы.
    storeFrame(db);
    process.env[SCREENSHOT_BROWSER_ENV] = process.execPath; // заведомо существует
    const shooterRoot = mkdtempSync(join(tmpdir(), 'fd-shooter-root-'));

    // Только браузер, без каталогов обмена — ещё НЕ поддержано.
    process.env.FD_SCREENSHOT_JOB_ROOT = shooterRoot;
    let body = (await (await makeApp(db).request('/api/projects/p1/screenshot/status')).json()) as {
      data: ScreenshotStatusDto;
    };
    expect(body.data.supported).toBe(false);

    // Съёмщик развёрнут — поддержано.
    mkdirSync(join(shooterRoot, 'in'), { recursive: true });
    mkdirSync(join(shooterRoot, 'out'), { recursive: true });
    body = (await (await makeApp(db).request('/api/projects/p1/screenshot/status')).json()) as {
      data: ScreenshotStatusDto;
    };
    expect(body.data.supported).toBe(true);
  });

  it('оператор состояние видит', async () => {
    const res = await makeApp(db, 'operator').request('/api/projects/p1/screenshot/status');
    expect(res.status).toBe(200);
  });

  it('404 на несуществующий проект', async () => {
    const res = await makeApp(db).request('/api/projects/nope/screenshot/status');
    expect(res.status).toBe(404);
  });
});
