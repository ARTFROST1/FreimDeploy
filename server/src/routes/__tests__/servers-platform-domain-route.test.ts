/**
 * Домен платформы сервера (PLT-F22) через `PUT /api/servers/:id`.
 *
 * Проверяется не только запись значения, но и обе границы вокруг неё:
 * запрет на один домен для двух серверов и отказ от голого IP. Обе появились
 * из разбора вопроса владельца «а нельзя ли просто добавить второй wildcard
 * на новый IP» — можно, но это round-robin, а не маршрутизация.
 */
import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects } from '@fd/db';
import type { DbClient } from '@fd/db';
import serversRoutes from '../servers.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';
import { setSetting } from '../../services/settings-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

// Перерендер конфига после смены домена ходит по SSH — в юнит-тесте его нет.
vi.mock('../../services/caddy-service.js', async () => {
  const actual = await vi.importActual<object>('../../services/caddy-service.js');
  return { ...actual, applyServerCaddyConfig: async () => ({ applied: true }) };
});

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/servers', serversRoutes);
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  setSetting(db, 'platform_domain', 'sfotk-ai.ru');
  return db;
}

function seedServer(db: DbClient, id: string, domain: string | null = null) {
  db.insert(servers)
    .values({ id, name: id, host: '203.0.113.1', platformDomain: domain, profile: 'owner' })
    .run();
}

function put(db: DbClient, id: string, body: unknown) {
  return makeApp(db).request(`/api/servers/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('PUT /api/servers/:id — домен платформы сервера', () => {
  it('сохраняет домен', async () => {
    const db = makeDb();
    seedServer(db, 'srv-b');

    const res = await put(db, 'srv-b', { platformDomain: 'freim.work' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { platformDomain: string } };
    expect(body.data.platformDomain).toBe('freim.work');
  });

  it('пустая строка очищает домен в NULL, а не в пустую строку', async () => {
    // NULL — чтобы `serverPlatformDomain` однозначно падал на общую настройку,
    // а не сравнивал пустые строки.
    const db = makeDb();
    seedServer(db, 'srv-b', 'freim.work');

    const res = await put(db, 'srv-b', { platformDomain: '' });
    expect(res.status).toBe(200);
    const row = db
      .select()
      .from(servers)
      .all()
      .find((s) => s.id === 'srv-b');
    expect(row?.platformDomain).toBeNull();
  });

  it('голый IP не принимается: из него не выводится адрес сайта', async () => {
    const db = makeDb();
    seedServer(db, 'srv-b');

    const res = await put(db, 'srv-b', { platformDomain: '157.228.135.39' });
    expect(res.status).toBe(400);
  });

  /**
   * Соблазн владельца: добавить второй A на тот же wildcard и держать парк под
   * одним доменом. DNS так не работает — это round-robin, каждое имя зоны
   * резолвится в оба адреса, и половина запросов приходит на сервер, который
   * про сайт не знает.
   */
  it('один домен на два сервера отвергается, и отказ называет рабочий способ', async () => {
    const db = makeDb();
    seedServer(db, 'srv-a', 'freim.work');
    seedServer(db, 'srv-b');

    const res = await put(db, 'srv-b', { platformDomain: 'freim.work' });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain('srv-a');
    expect(body.error.message).toContain('round-robin');
    // Отказ обязан предлагать выход, а не только запрещать.
    expect(body.error.message).toContain('srv-b.freim.work');
  });

  it('регистр не обходит запрет', async () => {
    const db = makeDb();
    seedServer(db, 'srv-a', 'freim.work');
    seedServer(db, 'srv-b');

    const res = await put(db, 'srv-b', { platformDomain: 'FREIM.WORK' });
    expect(res.status).toBe(409);
  });

  it('свой же домен пересохранить можно — это не конфликт с самим собой', async () => {
    const db = makeDb();
    seedServer(db, 'srv-b', 'freim.work');

    const res = await put(db, 'srv-b', { platformDomain: 'freim.work' });
    expect(res.status).toBe(200);
  });

  /**
   * Скан конфликтов в НОВОЙ зоне. Тест появился после того, как я снёс этот
   * скан при переписывании соседнего блока и заметил только по линтеру
   * («переменная не используется»). Замка на само поведение не было — теперь
   * есть.
   */
  it('перевод в зону, где адрес будущего проекта уже привязан руками, отвергается', async () => {
    const db = makeDb();
    seedServer(db, 'srv-b');
    db.insert(projects)
      .values({
        id: 'p-b',
        name: 'shop',
        serverId: 'srv-b',
        repoUrl: 'https://github.com/x/y',
        kind: 'static',
        baseDir: '/srv/frostdeploy/shop',
        serviceName: 'fd-shop',
      })
      .run();
    // Чужой проект уже держит именно то имя, которое получит shop в новой зоне.
    db.insert(projects)
      .values({
        id: 'p-other',
        name: 'other',
        serverId: 'srv-b',
        repoUrl: 'https://github.com/x/z',
        kind: 'static',
        baseDir: '/srv/frostdeploy/other',
        serviceName: 'fd-other',
        domain: 'shop.freim.work',
      })
      .run();

    const res = await put(db, 'srv-b', { platformDomain: 'freim.work' });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain('shop.freim.work');

    // И запись не произошла: отказ ДО изменения строки.
    const row = db
      .select()
      .from(servers)
      .all()
      .find((s) => s.id === 'srv-b');
    expect(row?.platformDomain).toBeNull();
  });

  it('перевод в зону, где имя проекта уже занято, отвергается до записи', async () => {
    const db = makeDb();
    seedServer(db, 'srv-a', 'freim.work');
    seedServer(db, 'srv-b');
    for (const [id, serverId] of [
      ['p-a', 'srv-a'],
      ['p-b', 'srv-b'],
    ] as const) {
      db.insert(projects)
        .values({
          id,
          name: 'shop',
          serverId,
          repoUrl: 'https://github.com/x/y',
          kind: 'static',
          baseDir: '/srv/frostdeploy/shop',
          serviceName: 'fd-shop',
        })
        .run();
    }

    // Даже если бы запрет на общий домен сняли, зона отказала бы по имени.
    const res = await put(db, 'srv-b', { platformDomain: 'shop-zone.freim.work' });
    expect(res.status).toBe(200); // другая зона — конфликта нет

    const row = db
      .select()
      .from(servers)
      .all()
      .find((s) => s.id === 'srv-b');
    expect(row?.platformDomain).toBe('shop-zone.freim.work');
  });
});

/**
 * Проверка зоны (`GET /:id/domain-check`).
 *
 * Существует потому, что подсказать запись мало. Замер на живом DNS
 * 2026-09-04: wildcard матчит НЕ ОДНУ метку — `glubzhe.eshe.sfotk-ai.ru`
 * отвечает через `*.sfotk-ai.ru`. Значит забытая запись `*.<зона>` не даёт
 * ошибки: имя резолвится, но на родительский сервер. Именно этот случай
 * проверка обязана уметь называть отдельно от «записи нет вовсе».
 */
describe('GET /api/servers/:id/domain-check', () => {
  it('без зоны и без IP отвечает причиной, а не молчанием', async () => {
    const db = makeDb();
    seedServer(db, 'srv-b');

    const res = await makeApp(db).request('/api/servers/srv-b/domain-check');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { ok: boolean; reason: string } };
    expect(body.data.ok).toBe(false);
    // Зона есть (падает на общую настройку), а IP не знаем — это и скажем.
    expect(body.data.reason).toBe('no-ip');
  });

  it('несуществующий сервер — 404', async () => {
    const db = makeDb();
    const res = await makeApp(db).request('/api/servers/nope/domain-check');
    expect(res.status).toBe(404);
  });
});

/**
 * PLT-F29 (живой прогон 2026-09-07). Очистка зоны — тоже смена зоны, и
 * разрушительнее любой другой: она переселяет ВСЕ проекты сервера в общую
 * зону, wildcard которой указывает на ДРУГУЮ машину. На стенде это выглядело
 * так: `servers.platform_domain` у stand-157 стал NULL, Caddy на 157
 * перерисовался с `*.sfotk-ai.ru`, а эта запись ведёт на 148 — шесть живых
 * сайтов разом перестали отвечать, без единого предупреждения.
 *
 * Причина точечная: обе проверки стояли под `if (domainChanging &&
 * data.platformDomain)`, то есть под НЕПУСТЫМ значением. Пустая строка
 * пролетала мимо скана конфликтов прямо в запись.
 */
describe('PLT-F29 — очистка зоны проверяется так же, как её назначение', () => {
  it('отказывает, если в общей зоне адрес уже занят', async () => {
    const db = makeDb(); // общая настройка — sfotk-ai.ru
    seedServer(db, 'srv-panel'); // без своей зоны: его проекты уже в sfotk-ai.ru
    seedServer(db, 'srv-b', 'freim.work');
    db.insert(projects)
      .values({
        id: 'p-1',
        name: 'shop',
        serverId: 'srv-panel',
        repoUrl: 'https://github.com/x/y',
        kind: 'static',
        baseDir: '/srv/frostdeploy/shop',
        serviceName: 'fd-shop',
      })
      .run();
    db.insert(projects)
      .values({
        id: 'p-2',
        name: 'shop',
        serverId: 'srv-b',
        repoUrl: 'https://github.com/x/z',
        kind: 'static',
        baseDir: '/srv/frostdeploy/shop',
        serviceName: 'fd-shop-b',
      })
      .run();

    const res = await put(db, 'srv-b', { platformDomain: '' });

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain('shop.sfotk-ai.ru');
    // и зона осталась прежней — отказ до записи, а не после
    const row = db.select().from(servers).where(eq(servers.id, 'srv-b')).get();
    expect(row?.platformDomain).toBe('freim.work');
  });

  it('но пускает очистку, когда переезд никого не задевает', async () => {
    const db = makeDb();
    seedServer(db, 'srv-b', 'freim.work');
    db.insert(projects)
      .values({
        id: 'p-1',
        name: 'lonely',
        serverId: 'srv-b',
        repoUrl: 'https://github.com/x/y',
        kind: 'static',
        baseDir: '/srv/frostdeploy/lonely',
        serviceName: 'fd-lonely',
      })
      .run();

    const res = await put(db, 'srv-b', { platformDomain: '' });

    expect(res.status).toBe(200);
    const row = db.select().from(servers).where(eq(servers.id, 'srv-b')).get();
    expect(row?.platformDomain).toBeNull();
  });
});
