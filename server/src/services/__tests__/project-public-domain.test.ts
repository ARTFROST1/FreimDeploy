import { resolve } from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import { describe, it, expect } from 'vitest';

import * as schema from '@fd/db';
import { servers, projects, domains, services } from '@fd/db';
import type { DbClient } from '@fd/db';

import { setSetting } from '../settings-service.js';
import { projectPublicDomain } from '../favicon-service.js';

/**
 * Какой адрес панель считает публичным лицом проекта — общий ответ для иконки
 * и для превью.
 *
 * Правило до 0.14.3 смотрело ТОЛЬКО в таблицу доменов, и на живом стенде это
 * выглядело как «панель снимает лишь чужие серверы»: превью и иконки получили
 * ровно те два проекта, у которых заведён свой домен, а четыре оставшихся — ни
 * одного, независимо от сервера. Совпадение читалось как закономерность про
 * серверы, хотя причина была одна.
 *
 * Поэтому тесты ниже нарочно расставляют проекты по РАЗНЫМ серверам с разными
 * доменами платформы: если однажды кто-то снова свяжет ответ с тем, «свой ли
 * это сервер», они это покажут.
 */

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  // Свой сервер панели — домен платформы берётся из общей настройки.
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  // Второстепенный сервер со СВОИМ доменом платформы (PLT-F22).
  db.insert(servers)
    .values({
      id: 'remote',
      name: 'stand',
      host: '203.0.113.7',
      isLocal: false,
      status: 'online',
      platformDomain: 'freim.work',
    })
    .run();
  setSetting(db, 'platform_domain', 'sfotk-ai.ru');
  return db;
}

function seed(
  db: DbClient,
  id: string,
  name: string,
  serverId: string,
  role: 'web' | 'worker' = 'web',
) {
  db.insert(projects)
    .values({
      id,
      name,
      serverId,
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      baseDir: `/srv/frostdeploy/${name}`,
      serviceName: `fd-${name}`,
      status: 'active',
    })
    .run();
  // Адрес есть у того, у кого есть МАРШРУТ, а маршрут заводится по строке
  // сервиса — поэтому она обязательна и в фикстуре.
  db.insert(services)
    .values({
      id: `s-${id}`,
      projectId: id,
      serverId,
      name: 'app',
      runtime: role === 'worker' ? 'node' : 'static',
      role,
      port: null,
      serviceName: `fd-${name}`,
      status: 'active',
    })
    .run();
  return db
    .select()
    .from(projects)
    .all()
    .find((p) => p.id === id)!;
}

describe('projectPublicDomain', () => {
  it('без своего домена отдаёт ПЛАТФОРМЕННЫЙ адрес, а не null', () => {
    // Ровно тот случай, который до 0.14.3 оставлял проект без иконки и превью
    // навсегда, хотя адрес у него есть и обслуживается Caddy по wildcard.
    const db = makeDb();
    const p = seed(db, 'p1', 'shop', 'local');
    expect(projectPublicDomain(db, p)).toBe('shop.sfotk-ai.ru');
  });

  it('свой домен важнее платформенного — его видят посетители', () => {
    const db = makeDb();
    const p = seed(db, 'p1', 'shop', 'local');
    db.insert(domains).values({ projectId: 'p1', domain: 'shop.ru', isPrimary: true }).run();
    expect(projectPublicDomain(db, p)).toBe('shop.ru');
  });

  it('домен-редирект платформенный адрес НЕ вытесняет', () => {
    // Редирект отдаёт 30x, а не сайт: снимать с него нечего, и откатиться на
    // платформенный адрес полезнее, чем вернуть null.
    const db = makeDb();
    const p = seed(db, 'p1', 'shop', 'local');
    db.insert(domains)
      .values({ projectId: 'p1', domain: 'www.shop.ru', isPrimary: true, redirectTo: 'shop.ru' })
      .run();
    expect(projectPublicDomain(db, p)).toBe('shop.sfotk-ai.ru');
  });

  it('на втором сервере берётся ЕГО домен платформы, а не общая настройка', () => {
    // PLT-F22: wildcard-запись указывает на конкретную машину, и адрес из
    // общей настройки увёл бы съёмку на чужой сервер.
    const db = makeDb();
    const p = seed(db, 'p2', 'blog', 'remote');
    expect(projectPublicDomain(db, p)).toBe('blog.freim.work');
  });

  it('ответ не зависит от того, СВОЙ сервер или чужой', () => {
    // Прямая проверка против неверной модели «панель умеет только чужие
    // серверы»: два одинаковых проекта на разных серверах ведут себя одинаково.
    const db = makeDb();
    const own = seed(db, 'a', 'same', 'local');
    const other = seed(db, 'b', 'same2', 'remote');
    expect(projectPublicDomain(db, own)).not.toBeNull();
    expect(projectPublicDomain(db, other)).not.toBeNull();
  });

  it('ВОРКЕРУ адреса нет — платформенное имя выводится, а маршрут не заводится', () => {
    // Имя `<проект>.<домен платформы>` выводится по правилу и существует у
    // любого проекта, включая тот, что ничего не отдаёт по HTTP. Пока это имя
    // считалось адресом, воркер попадал в очередь на съёмку, падал по TLS,
    // уходил в шестичасовой откат и возвращался — четыре запуска браузера в
    // сутки ради адреса, которого нет.
    const db = makeDb();
    const p = seed(db, 'w1', 'bot', 'local', 'worker');
    expect(projectPublicDomain(db, p)).toBeNull();
  });

  it('и СВОЙ домен воркера не спасает — Caddy не маршрутизирует и его', () => {
    // Строка в `domains` — это намерение, а не маршрут: `collectServerSites`
    // выдаёт домены проекта тому же primary-сервису и под тем же условием.
    // Если бы проверка стояла только на платформенной ветке, воркер с руками
    // привязанным доменом обходил бы её.
    const db = makeDb();
    const p = seed(db, 'w1', 'bot', 'local', 'worker');
    db.insert(domains).values({ projectId: 'w1', domain: 'bot.ru', isPrimary: true }).run();
    expect(projectPublicDomain(db, p)).toBeNull();
  });

  it('проект БЕЗ строк сервисов адреса не имеет — маршрутов у него тоже нет', () => {
    // `collectServerSites`: `if (svcs.length === 0) return []`. Мнение здесь
    // обязано совпадать с тем файлом, иначе панель пойдёт снимать имя, на
    // которое никто не отвечает.
    const db = makeDb();
    const p = seed(db, 'p1', 'shop', 'local');
    db.delete(services).where(eq(services.projectId, 'p1')).run();
    expect(projectPublicDomain(db, p)).toBeNull();
  });

  it('остановленный сервис маршрут теряет — вместе с ним и адрес', () => {
    const db = makeDb();
    const p = seed(db, 'p1', 'shop', 'local');
    db.update(services).set({ status: 'stopped' }).where(eq(services.projectId, 'p1')).run();
    expect(projectPublicDomain(db, p)).toBeNull();
  });

  it('null, когда домена платформы нет вовсе — выдумывать адрес нельзя', () => {
    const db = makeDb();
    setSetting(db, 'platform_domain', '');
    const p = seed(db, 'p1', 'shop', 'local');
    expect(projectPublicDomain(db, p)).toBeNull();
  });
});
