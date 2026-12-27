import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects, services } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Executor } from '../../lib/executor/index.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

/**
 * ROADMAP §3.50 — вкладка «Приложение» читала журнал НЕ ТОГО хоста.
 *
 * `getServiceLogs` запускала `journalctl` ЛОКАЛЬНО (`execFileSync`), без
 * executor'а. Для проекта на удалённом сервере это значило, что панель
 * показывает журнал СВОЕГО хоста: пустоту в лучшем случае, чужие строки — в
 * худшем, пока владелец уверен, что смотрит логи своего сайта.
 *
 * У маршрута теперь ДВА замка, и оба обязательны:
 *  1. ФОРМА имени (`SERVICE_NAME_PATTERN`) — она и раньше структурно
 *     исключала журнал самой панели (`frostdeploy`, без `-<суффикса>`) и агента
 *     бэкапов (`fd-backup@…`, `@` не в классе символов). НЕ ОСЛАБЛЕНА.
 *  2. БД (`locateServiceUnit`) — читается только тот юнит, который панель знает
 *     строкой `services` или `projects`, и только на ТОМ сервере, где строка
 *     живёт. Это СУЖЕНИЕ: имя правильной формы, которого панель не знает,
 *     раньше читалось на хосте панели, а теперь не читается нигде.
 */

/** Сервер, для которого попросили executor, — то есть хост, где реально читают. */
const executorFor: string[] = [];
/** argv команд, ушедших в executor. */
const execCalls: Array<{ cmd: string; args: string[] }> = [];

const fakeExecutor: Executor = {
  target: 'fake',
  exec: vi.fn(async (cmd: string, args: string[] = []) => {
    execCalls.push({ cmd, args });
    return {
      stdout: 'Sep 03 20:00:00 host app[1]: hello from the project host\n',
      stderr: '',
      exitCode: 0,
    };
  }) as unknown as Executor['exec'],
  execShell: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
  writeFile: vi.fn(async () => {}),
  readFile: vi.fn(async () => ''),
  fileExists: vi.fn(async () => true),
};

vi.mock('../../lib/executor/index.js', async () => {
  const actual = await vi.importActual<object>('../../lib/executor/index.js');
  return {
    ...actual,
    getExecutor: async (server: { id: string }) => {
      executorFor.push(server.id);
      return fakeExecutor;
    },
  };
});

const systemRoutes = (await import('../system.js')).default;

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedServer(
  db: DbClient,
  id: string,
  opts: { isLocal?: boolean; profile?: 'owner' | 'guest' } = {},
) {
  db.insert(servers)
    .values({
      id,
      name: id,
      host: `${id}.example.com`,
      isLocal: opts.isLocal ?? false,
      profile: opts.profile ?? 'owner',
    })
    .run();
}

function seedProject(db: DbClient, opts: { name: string; serverId: string; serviceName: string }) {
  return db
    .insert(projects)
    .values({
      name: opts.name,
      serverId: opts.serverId,
      repoUrl: `https://github.com/acme/${opts.name}`,
      kind: 'node',
      baseDir: `/srv/frostdeploy/${opts.name}`,
      serviceName: opts.serviceName,
    })
    .returning({ id: projects.id })
    .get().id;
}

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  // Task П4: the router is mounted without the real middleware stack, so the
  // `requirePermission('view')` gate has no caller to check unless one is put
  // on the context explicitly. `db` too — the real stack injects it.
  app.use('*', withUser({ role: 'owner' }));
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.route('/api/system', systemRoutes);
  return app;
}

beforeEach(() => {
  executorFor.length = 0;
  execCalls.length = 0;
});

describe('GET /api/system/logs/:serviceName — форма имени (замок не ослаблен)', () => {
  it("cannot reach the panel's OWN journal, nor the backup agent's", async () => {
    // Задача П4, ревью M9: маршрут открыт праву `view`, которое есть у
    // оператора, поэтому важно, ЧТО он способен прочитать. Два юнита на хосте
    // панели, чьи журналы что-то утекают, форма исключает СТРУКТУРНО: сама
    // панель зовётся `frostdeploy` (без `-<суффикса>`), а агент бэкапов
    // шаблонный (`fd-backup@platform`), и `@` не входит в класс символов.
    const db = makeDb();
    const app = makeApp(db);
    for (const unit of ['frostdeploy', 'fd-backup@platform', 'frostdeploy.service', 'fd-backup@']) {
      const res = await app.request(`/api/system/logs/${encodeURIComponent(unit)}`);
      expect(res.status, `${unit} must be rejected`).toBe(400);
    }
    // Отказ по ФОРМЕ — до всякого транспорта: ни одного соединения не открыто.
    expect(executorFor).toEqual([]);
  });

  it('rejects shell-injection shapes with 400', async () => {
    const app = makeApp(makeDb());
    const res = await app.request(`/api/system/logs/${encodeURIComponent('fd-x; rm -rf /')}`);
    expect(res.status).toBe(400);
    expect(executorFor).toEqual([]);
  });

  it('rejects a name outside the pattern with 400', async () => {
    const app = makeApp(makeDb());
    expect((await app.request('/api/system/logs/sshd')).status).toBe(400);
  });
});

describe('GET /api/system/logs/:serviceName — журнал читается на хосте ПРОЕКТА (§3.50)', () => {
  it('идёт на УДАЛЁННЫЙ сервер проекта, а не на хост панели', async () => {
    const db = makeDb();
    seedServer(db, 'srv-panel', { isLocal: true });
    seedServer(db, 'srv-remote');
    const projectId = seedProject(db, {
      name: 'astro-starter',
      serverId: 'srv-remote',
      serviceName: 'fd-astro-starter',
    });
    db.insert(services)
      .values({
        projectId,
        serverId: 'srv-remote',
        name: 'app',
        runtime: 'node',
        serviceName: 'fd-astro-starter',
      })
      .run();

    const res = await makeApp(db).request('/api/system/logs/fd-astro-starter');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { logs: string[] } };
    expect(body.data.logs).toEqual(['Sep 03 20:00:00 host app[1]: hello from the project host']);

    // Главное утверждение волны: транспорт создан для сервера ПРОЕКТА.
    expect(executorFor).toEqual(['srv-remote']);
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]!.cmd).toBe('journalctl');
    expect(execCalls[0]!.args).toContain('fd-astro-starter');
  });

  it('уважает ?lines= и передаёт его journalctl', async () => {
    const db = makeDb();
    seedServer(db, 'srv-remote');
    seedProject(db, { name: 'shop', serverId: 'srv-remote', serviceName: 'fd-shop' });

    const res = await makeApp(db).request('/api/system/logs/fd-shop?lines=42');
    expect(res.status).toBe(200);
    expect(execCalls[0]!.args).toEqual([
      '-u',
      'fd-shop',
      '-n',
      '42',
      '--no-pager',
      '--output=short',
    ]);
  });

  it('находит хост по строке ПРОЕКТА, когда строки сервиса ещё нет (проект не деплоился)', async () => {
    const db = makeDb();
    seedServer(db, 'srv-remote');
    seedProject(db, { name: 'fresh', serverId: 'srv-remote', serviceName: 'fd-fresh' });

    expect((await makeApp(db).request('/api/system/logs/fd-fresh')).status).toBe(200);
    expect(executorFor).toEqual(['srv-remote']);
  });

  it('still accepts the legacy frostdeploy-<project> form', async () => {
    const db = makeDb();
    seedServer(db, 'srv-remote');
    seedProject(db, {
      name: 'old-site',
      serverId: 'srv-remote',
      serviceName: 'frostdeploy-old-site',
    });
    expect((await makeApp(db).request('/api/system/logs/frostdeploy-old-site')).status).toBe(200);
  });

  it('accepts a doubled fd- prefix (project literally named fd-test-node-ssr)', async () => {
    const db = makeDb();
    seedServer(db, 'srv-remote');
    seedProject(db, {
      name: 'fd-test-node-ssr',
      serverId: 'srv-remote',
      serviceName: 'fd-fd-test-node-ssr',
    });
    expect((await makeApp(db).request('/api/system/logs/fd-fd-test-node-ssr')).status).toBe(200);
  });

  // СУЖЕНИЕ маршрута, а не послабление: до §3.50 такое имя читалось на хосте
  // ПАНЕЛИ — то есть отдавало журнал произвольного `fd-*`-юнита control plane.
  it('имя правильной формы, которого панель не знает, не читается НИГДЕ (404)', async () => {
    const db = makeDb();
    seedServer(db, 'srv-panel', { isLocal: true });
    const res = await makeApp(db).request('/api/system/logs/fd-someone-elses-unit');
    expect(res.status).toBe(404);
    expect(executorFor).toEqual([]);
    expect(execCalls).toEqual([]);
  });

  it('недоступный журнал — строка в ответе, а не 500', async () => {
    const db = makeDb();
    seedServer(db, 'srv-remote');
    seedProject(db, { name: 'shop', serverId: 'srv-remote', serviceName: 'fd-shop' });
    (fakeExecutor.exec as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => ({
      stdout: '',
      stderr: 'Failed to add match: Invalid argument',
      exitCode: 1,
    }));

    const res = await makeApp(db).request('/api/system/logs/fd-shop');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { logs: string[] } };
    expect(body.data.logs[0]).toContain('недоступен');
  });

  // Guest-режим похоронен, но строки на живых установках остались: чужая
  // инфраструктура, где панель не ставит юнитов и не ходит за их логами.
  it('guest-сервер: честная строка, без попытки соединения', async () => {
    const db = makeDb();
    seedServer(db, 'srv-guest', { profile: 'guest' });
    seedProject(db, { name: 'foreign', serverId: 'srv-guest', serviceName: 'fd-foreign' });

    const res = await makeApp(db).request('/api/system/logs/fd-foreign');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { logs: string[] } };
    expect(body.data.logs[0]).toContain('guest');
    expect(executorFor).toEqual([]);
  });
});

describe('GET /api/system/logs/:serviceName — одно имя на двух серверах', () => {
  /**
   * `unique(server_id, service_name)` — уникальность в пределах СЕРВЕРА, а не
   * платформы: один и тот же `fd-<проект>` законно живёт на двух серверах.
   * Молча выбрать первого попавшегося значило бы вернуться к исходному дефекту
   * другим путём, поэтому неоднозначность явная.
   */
  function seedCollision(db: DbClient) {
    seedServer(db, 'srv-a');
    seedServer(db, 'srv-b');
    const a = seedProject(db, { name: 'shop', serverId: 'srv-a', serviceName: 'fd-shop' });
    // Имя проекта уникально на платформе, поэтому второй проект зовётся иначе,
    // а совпадает именно ИМЯ ЮНИТА — так бывает после переезда/импорта.
    const b = seedProject(db, { name: 'shop-2', serverId: 'srv-b', serviceName: 'fd-shop' });
    return { a, b };
  }

  it('отвечает 409 и просит projectId, а не выбирает сервер сам', async () => {
    const db = makeDb();
    seedCollision(db);
    const res = await makeApp(db).request('/api/system/logs/fd-shop');
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('AMBIGUOUS_SERVICE');
    expect(executorFor).toEqual([]);
  });

  it('с projectId читает журнал именно того сервера', async () => {
    const db = makeDb();
    const { b } = seedCollision(db);
    const res = await makeApp(db).request(`/api/system/logs/fd-shop?projectId=${b}`);
    expect(res.status).toBe(200);
    expect(executorFor).toEqual(['srv-b']);
  });

  it('projectId чужого проекта не даёт прочитать его юнит (404)', async () => {
    const db = makeDb();
    seedServer(db, 'srv-a');
    seedServer(db, 'srv-b');
    seedProject(db, { name: 'shop', serverId: 'srv-a', serviceName: 'fd-shop' });
    const other = seedProject(db, { name: 'blog', serverId: 'srv-b', serviceName: 'fd-blog' });

    const res = await makeApp(db).request(`/api/system/logs/fd-shop?projectId=${other}`);
    expect(res.status).toBe(404);
    expect(executorFor).toEqual([]);
  });
});
