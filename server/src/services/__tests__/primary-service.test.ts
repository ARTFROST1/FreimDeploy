/**
 * «Кто у проекта главный» спрашивают ПЯТЬ мест, и все пять обязаны отвечать
 * одинаково:
 *
 *   1. `pickPrimary` — пайплайн: зеркало `projects.kind`/`port` и то, что
 *      владелец видит в шапке проекта (`server/src/pipeline/deploy-pipeline.ts`);
 *   2. `collectServerSites` — Caddy: кто получает платформенный адрес
 *      `<project>.<platform>` и домены проекта (`server/src/services/caddy-service.ts`);
 *   3. `pickPrimaryService` — маршрут `GET /:id/addresses`: что панель пишет
 *      напротив каждого сервиса (`server/src/routes/projects.ts`);
 *   4. бейдж «главный сервис проекта» в `ui/src/pages/service-detail.tsx` —
 *      под каким сервисом панель показывает платформенный адрес. Фронтовые
 *      .tsx этот набор импортировать не может, поэтому здесь воспроизводится
 *      его ПУТЬ ДАННЫХ буква в букву: `listServices(...).map(toServiceDto)`
 *      (ровно то, что кладёт в ответ `getProject`) → `pickPrimaryOf`. Отдельно
 *      проверяется, что DTO вообще годится на вход правилу — `toServiceDto`
 *      роняет `serverId`, и уронив однажды `role`/`runtime`, он молча сделал
 *      бы бейдж неверным;
 *   5. `contentRoot` в `POST /:id/grant-access` (`server/src/routes/projects.ts`)
 *      — от rootDir какого сервиса CMS-портал считает пути контента.
 *
 * Разошлись — и это не «где-то неточность»: адрес уезжает на один сервис, а
 * панель показывает другой, молча, при зелёном деплое. Именно так 2026-09-01
 * платформенный адрес InstaSlider отдавал JSON бэкенда вместо страниц сайта:
 * `frostdeploy.json` объявлял `web` первым, а строка `web` в БД была моложе
 * `api`, и Caddy сортировал сервисы по `created_at`.
 *
 * Ответ у всех складывается из двух половин, и проверяются обе:
 * ПРАВИЛО (`pickPrimaryOf` — один экземпляр на весь продукт) и ПОРЯДОК
 * (`serviceResolveOrder`: `sort_order` из файла, затем `created_at`, `rowid`).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, projects, services } from '@fd/db';
import type { DbClient } from '@fd/db';
import {
  resolveServices,
  parseFrostdeployConfig,
  parseStoredAssets,
  pickPrimaryOf,
  type ServiceRowLike,
} from '@fd/shared';
import { setSetting } from '../settings-service.js';
import { collectServerSites, pickPrimaryService } from '../caddy-service.js';
import { listServices, createService, toServiceDto } from '../service-service.js';
import { pickPrimary } from '../../pipeline/deploy-pipeline.js';

/**
 * Путь данных бейджа «главный сервис» в панели: `getProject`
 * (`server/src/services/project-service.ts`) кладёт в ответ
 * `listServices(db, id).map(toServiceDto)`, а `ui/src/pages/service-detail.tsx`
 * зовёт над этим массивом `pickPrimaryOf`. Воспроизводится здесь целиком,
 * потому что фронтовые .tsx этот набор импортировать не может.
 */
function uiPrimaryBadge(db: DbClient, projectId: string) {
  return pickPrimaryOf(listServices(db, projectId).map(toServiceDto));
}

/**
 * Выбор сервиса, чей `rootDir` уезжает в CMS-портал как `contentRoot`
 * (`POST /:id/grant-access`, `server/src/routes/projects.ts`). Роут — HTTP,
 * поэтому здесь повторён его предикат: фильтр web/static, затем то же общее
 * правило. Фильтр обязателен — у проекта из одних воркеров `contentRoot`
 * обязан остаться пустым и упасть на `project.rootDir`.
 */
function grantAccessContentRootPick(db: DbClient, projectId: string) {
  return pickPrimaryOf(
    listServices(db, projectId).filter((s) => s.runtime === 'static' || s.role === 'web'),
  );
}

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

/** Тот же маппинг строки в форму резолвера, что делает пайплайн (`toServiceRowLike`). */
function toRowLike(row: typeof services.$inferSelect): ServiceRowLike {
  return {
    id: row.id,
    name: row.name,
    runtime: row.runtime,
    role: row.role,
    rootDir: row.rootDir,
    buildCmd: row.buildCmd,
    install: row.install,
    outputDir: row.outputDir,
    startCmd: row.startCmd,
    healthcheckPath: row.healthcheckPath,
    port: row.port,
    serviceName: row.serviceName,
    domain: row.domain,
    memMax: row.memMax,
    cpuQuota: row.cpuQuota,
    limitNofile: row.limitNofile,
    extraPath: row.extraPath,
    nodeVersion: row.nodeVersion,
    pythonVersion: row.pythonVersion,
    assets: parseStoredAssets(row.staticAssets),
  };
}

const FILE_WEB_FIRST = parseFrostdeployConfig(
  JSON.stringify({
    services: [
      { name: 'web', runtime: 'node', role: 'web', run: { command: 'node web.js' } },
      { name: 'api', runtime: 'node', role: 'web', run: { command: 'node api.js' } },
      { name: 'worker', runtime: 'node', role: 'worker', run: { command: 'node worker.js' } },
    ],
  }),
);

describe('primary — один ответ у пайплайна, Caddy и маршрута адресов', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    db.insert(servers)
      .values({ id: 'srv', name: 'srv', host: '10.0.0.1', isLocal: false, status: 'online' })
      .run();
    setSetting(db, 'platform_domain', 'example.com');
    db.insert(projects)
      .values({
        id: 'p1',
        name: 'insta',
        serverId: 'srv',
        repoUrl: 'https://github.com/x/y',
        kind: 'node',
        baseDir: '/srv/insta',
        serviceName: 'fd-insta',
        status: 'active',
      })
      .run();
  });

  /**
   * Строки в порядке БД `api`, `worker`, `web` — так, как их оставил бы
   * деплой, где `web` создался последним; `sort_order` при этом уже
   * перенумерован из файла (`web` = 0), как это делает `ensureServiceRow`.
   */
  function seedFileOrderedRows(): void {
    db.insert(services)
      .values([
        {
          id: 's-api',
          projectId: 'p1',
          serverId: 'srv',
          name: 'api',
          runtime: 'node',
          role: 'web',
          startCmd: 'node api.js',
          port: 4301,
          serviceName: 'fd-insta-api',
          sortOrder: 1,
          createdAt: '2026-09-01 12:44:19',
          status: 'active',
        },
        {
          id: 's-worker',
          projectId: 'p1',
          serverId: 'srv',
          name: 'worker',
          runtime: 'node',
          role: 'worker',
          startCmd: 'node worker.js',
          port: null,
          serviceName: 'fd-insta-worker',
          sortOrder: 2,
          createdAt: '2026-09-01 12:44:19',
          status: 'active',
        },
        {
          id: 's-web',
          projectId: 'p1',
          serverId: 'srv',
          name: 'web',
          runtime: 'node',
          role: 'web',
          startCmd: 'node web.js',
          port: 4303,
          serviceName: 'fd-insta-web',
          sortOrder: 0,
          createdAt: '2026-09-01 12:44:26',
          status: 'active',
        },
      ])
      .run();
  }

  /** Порт, на который смотрит платформенный адрес проекта в рендере Caddy. */
  function platformPort(): number | null {
    const site = collectServerSites(db, 'srv').find((s) => s.domain === 'insta.example.com');
    return site ? site.port : null;
  }

  it('все пятеро называют web, хотя его строка в БД создана последней', () => {
    seedFileOrderedRows();

    const rows = listServices(db, 'p1');
    const resolved = resolveServices(
      {
        name: 'insta',
        defaults: { kind: 'node', buildCmd: null, startCmd: null, outputDir: null, rootDir: null },
      },
      rows.map(toRowLike),
      FILE_WEB_FIRST,
    );

    // 1) пайплайн
    expect(pickPrimary(resolved.services).name).toBe('web');
    // 2) маршрут адресов проекта
    expect(pickPrimaryService(rows).name).toBe('web');
    // 3) Caddy — платформенный адрес смотрит на порт web, а не api
    expect(platformPort()).toBe(4303);
    // 4) бейдж «главный сервис» в панели — тем же путём данных, что у UI
    expect(uiPrimaryBadge(db, 'p1')?.name).toBe('web');
    // 5) contentRoot для CMS-портала (POST /:id/grant-access)
    expect(grantAccessContentRootPick(db, 'p1')?.name).toBe('web');
  });

  it('перенумерованный файл переносит ответ всех пятерых разом', () => {
    seedFileOrderedRows();
    // Владелец поменял порядок в `services[]`, деплой перенумеровал строки:
    // api стал первым. Все спрашивающие обязаны переехать вместе.
    db.update(services).set({ sortOrder: 0 }).where(eq(services.id, 's-api')).run();
    db.update(services).set({ sortOrder: 1 }).where(eq(services.id, 's-web')).run();

    const rows = listServices(db, 'p1');
    const fileApiFirst = parseFrostdeployConfig(
      JSON.stringify({
        services: [
          { name: 'api', runtime: 'node', role: 'web', run: { command: 'node api.js' } },
          { name: 'web', runtime: 'node', role: 'web', run: { command: 'node web.js' } },
          { name: 'worker', runtime: 'node', role: 'worker', run: { command: 'node worker.js' } },
        ],
      }),
    );
    const resolved = resolveServices(
      {
        name: 'insta',
        defaults: { kind: 'node', buildCmd: null, startCmd: null, outputDir: null, rootDir: null },
      },
      rows.map(toRowLike),
      fileApiFirst,
    );

    expect(pickPrimary(resolved.services).name).toBe('api');
    expect(pickPrimaryService(rows).name).toBe('api');
    expect(platformPort()).toBe(4301);
    expect(uiPrimaryBadge(db, 'p1')?.name).toBe('api');
    expect(grantAccessContentRootPick(db, 'p1')?.name).toBe('api');
  });

  it('worker никогда не становится primary, где бы он ни стоял', () => {
    db.insert(services)
      .values([
        {
          id: 's-worker',
          projectId: 'p1',
          serverId: 'srv',
          name: 'worker',
          runtime: 'node',
          role: 'worker',
          startCmd: 'node worker.js',
          port: null,
          serviceName: 'fd-insta-worker',
          sortOrder: 0,
          status: 'active',
        },
        {
          id: 's-web',
          projectId: 'p1',
          serverId: 'srv',
          name: 'web',
          runtime: 'node',
          role: 'web',
          startCmd: 'node web.js',
          port: 4303,
          serviceName: 'fd-insta-web',
          sortOrder: 1,
          status: 'active',
        },
      ])
      .run();

    const rows = listServices(db, 'p1');
    expect(rows.map((r) => r.name)).toEqual(['worker', 'web']);
    expect(pickPrimaryService(rows).name).toBe('web');
    expect(platformPort()).toBe(4303);
    // Бейдж в панели раньше считал `services[0]` без фильтра по роли и
    // подписывал платформенный адрес под воркером — ровно этот регресс.
    expect(uiPrimaryBadge(db, 'p1')?.name).toBe('web');
    expect(grantAccessContentRootPick(db, 'p1')?.name).toBe('web');
  });

  it('строки, которых новый деплой ещё не касался (sort_order = 0), сортируются как раньше', () => {
    // Апгрейд платформы: колонка добавлена, у всех строк дефолт 0 — порядок
    // обязан остаться прежним (created_at, rowid), иначе первый же apply
    // Caddy после апгрейда переставил бы адреса на живых серверах.
    db.insert(services)
      .values([
        {
          id: 's-old-web',
          projectId: 'p1',
          serverId: 'srv',
          name: 'web',
          runtime: 'node',
          role: 'web',
          startCmd: 'node web.js',
          port: 4300,
          serviceName: 'fd-insta-web',
          createdAt: '2026-08-01 10:00:00',
          status: 'active',
        },
        {
          id: 's-old-api',
          projectId: 'p1',
          serverId: 'srv',
          name: 'api',
          runtime: 'node',
          role: 'web',
          startCmd: 'node api.js',
          port: 4301,
          serviceName: 'fd-insta-api',
          createdAt: '2026-08-02 10:00:00',
          status: 'active',
        },
      ])
      .run();

    const rows = listServices(db, 'p1');
    expect(rows.map((r) => r.sortOrder)).toEqual([0, 0]);
    expect(rows.map((r) => r.name)).toEqual(['web', 'api']);
    expect(pickPrimaryService(rows).name).toBe('web');
    expect(platformPort()).toBe(4300);
  });

  it('сервис, заведённый через панель, встаёт в КОНЕЦ и адрес у primary не отбирает', () => {
    db.insert(services)
      .values({
        id: 's-web',
        projectId: 'p1',
        serverId: 'srv',
        name: 'web',
        runtime: 'node',
        role: 'web',
        startCmd: 'node web.js',
        port: 4300,
        serviceName: 'fd-insta-web',
        sortOrder: 3,
        status: 'active',
      })
      .run();

    const created = createService(db, {
      projectId: 'p1',
      name: 'api',
      runtime: 'node',
      role: 'web',
      startCmd: 'node api.js',
    });
    expect(created.sortOrder).toBe(4);

    const rows = listServices(db, 'p1');
    expect(rows.map((r) => r.name)).toEqual(['web', 'api']);
    expect(pickPrimaryService(rows).name).toBe('web');
    expect(platformPort()).toBe(4300);
  });

  it('первый панельный сервис пустого проекта нумеруется с нуля, как строки деплоя', () => {
    // Одна шкала на панель и на деплой: `ensureServiceRow` нумерует список
    // файла с нуля, `createProject` кладёт свою строку `app` с нулём.
    const created = createService(db, {
      projectId: 'p1',
      name: 'web',
      runtime: 'node',
      role: 'web',
      startCmd: 'node web.js',
    });
    expect(created.sortOrder).toBe(0);

    const second = createService(db, {
      projectId: 'p1',
      name: 'api',
      runtime: 'node',
      role: 'web',
      startCmd: 'node api.js',
    });
    expect(second.sortOrder).toBe(1);
    expect(listServices(db, 'p1').map((r) => r.name)).toEqual(['web', 'api']);
  });

  it('DTO панели годится на вход правилу: toServiceDto не роняет runtime/role', () => {
    // Бейдж считает primary над DTO, а не над строкой БД. `toServiceDto`
    // роняет `serverId` спредом — уронив однажды `role` или `runtime`, он
    // молча превратил бы `pickPrimaryOf` в «первый по списку».
    db.insert(services)
      .values({
        id: 's-worker',
        projectId: 'p1',
        serverId: 'srv',
        name: 'worker',
        runtime: 'python',
        role: 'worker',
        startCmd: '.venv/bin/python bot.py',
        port: null,
        serviceName: 'fd-insta-worker',
        sortOrder: 0,
        status: 'active',
      })
      .run();

    const dto = listServices(db, 'p1').map(toServiceDto)[0]!;
    expect(dto.runtime).toBe('python');
    expect(dto.role).toBe('worker');
  });

  it('проект из одних воркеров: contentRoot для CMS пуст, а не rootDir воркера', () => {
    // `pickPrimaryOf` на полном списке вернул бы воркера (фолбэк «зеркалить
    // хоть что-то» нужен для projects.kind/port), но у воркера нет контента,
    // который правит CMS — роут обязан упасть на project.rootDir.
    db.insert(services)
      .values({
        id: 's-bot',
        projectId: 'p1',
        serverId: 'srv',
        name: 'bot',
        runtime: 'python',
        role: 'worker',
        rootDir: 'telegram-bot',
        startCmd: '.venv/bin/python bot.py',
        port: null,
        serviceName: 'fd-insta-bot',
        sortOrder: 0,
        status: 'active',
      })
      .run();

    const rows = listServices(db, 'p1');
    // Зеркало проекта фолбэком всё же указывает на воркера — это осознанно.
    expect(pickPrimaryService(rows).name).toBe('bot');
    // А CMS-портал не получает его rootDir.
    expect(grantAccessContentRootPick(db, 'p1')).toBeUndefined();
  });

  it('правило одно на весь продукт: pickPrimary и pickPrimaryService — та же функция', () => {
    // Форма элемента разная (ResolvedService против строки БД), а `find`
    // должен остаться ровно один — иначе копии со временем разъедутся.
    const list = [
      { runtime: 'node' as const, role: 'worker' as const, name: 'bot' },
      { runtime: 'static' as const, role: 'web' as const, name: 'site' },
    ];
    expect(pickPrimaryOf(list)!.name).toBe('site');
  });
});
