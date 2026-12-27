/**
 * Реестр занятых адресов (QA F-37).
 *
 * До него привязка своего домена смотрела ровно в одну таблицу — `domains` — и
 * не видела ничего выводимого: платформенный адрес любого проекта, адрес
 * панели, адрес портала. На живом сервере владелец привязал
 * `random.<домен платформы>` к проекту, и это сработало; тем же способом можно
 * было снять панель с её собственного маршрута вместе с проверкой клиентского
 * сертификата.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { eq } from 'drizzle-orm';
import { servers, projects, domains, services } from '@fd/db';
import type { DbClient } from '@fd/db';
import { setSetting } from '../settings-service.js';
import {
  addressOwner,
  platformAddressConflict,
  platformDomainConflicts,
} from '../address-registry.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  return db;
}

function seedProject(db: DbClient, id: string, name: string, domain: string | null = null) {
  db.insert(projects)
    .values({
      id,
      name,
      serverId: 'local',
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      domain,
      baseDir: `/srv/frostdeploy/${name}`,
      serviceName: `fd-${name}`,
      status: 'active',
    })
    .run();
}

describe('addressOwner — системные адреса', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    setSetting(db, 'platform_domain', 'sfotk-ai.ru');
    setSetting(db, 'admin_domain', 'frostdeploy.sfotk-ai.ru');
  });

  it('адрес панели занят панелью и объясняет про клиентский сертификат', () => {
    const owner = addressOwner(db, 'frostdeploy.sfotk-ai.ru');
    expect(owner.kind).toBe('panel');
    expect(owner.reason).toMatch(/панел/i);
    expect(owner.reason).toMatch(/сертификат/i);
  });

  it('адрес портала занят порталом', () => {
    const owner = addressOwner(db, 'cms.sfotk-ai.ru');
    expect(owner.kind).toBe('portal');
  });

  it('регистр имени не имеет значения — хосты регистронезависимы', () => {
    expect(addressOwner(db, 'FrostDeploy.SFOTK-ai.RU').kind).toBe('panel');
  });
});

describe('addressOwner — пространство имён платформы', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    setSetting(db, 'platform_domain', 'sfotk-ai.ru');
    setSetting(db, 'admin_domain', 'frostdeploy.sfotk-ai.ru');
    seedProject(db, 'p1', 'shop');
  });

  it('платформенный адрес другого проекта называет этот проект', () => {
    const owner = addressOwner(db, 'shop.sfotk-ai.ru');
    expect(owner.kind).toBe('platform-address');
    expect(owner.projectName).toBe('shop');
    expect(owner.reason).toMatch(/переименован|имени проекта/i);
  });

  it('свободное имя под доменом платформы всё равно занять нельзя', () => {
    // Ровно то, что сработало на живом сервере: имя никем не занято, но зона
    // наша, и адрес в ней выдаётся по имени проекта.
    const owner = addressOwner(db, 'random.sfotk-ai.ru', { forProjectId: 'p1' });
    expect(owner.kind).toBe('platform-namespace');
    expect(owner.reason).toMatch(/адресное пространство платформы/i);
  });

  it('сам апекс домена платформы остаётся свободным — он под лендинг владельца', () => {
    expect(addressOwner(db, 'sfotk-ai.ru').kind).toBe('free');
  });

  it('чужой домен свободен', () => {
    expect(addressOwner(db, 'sfotk-ai.online').kind).toBe('free');
  });

  it('www.<свой домен проекта> разрешён — это явный редирект на основной домен', () => {
    db.insert(domains).values({ projectId: 'p1', domain: 'sfotk-ai.ru', isPrimary: true }).run();
    expect(addressOwner(db, 'www.sfotk-ai.ru', { forProjectId: 'p1' }).kind).toBe('free');
  });

  it('…но не чужому проекту', () => {
    db.insert(domains).values({ projectId: 'p1', domain: 'sfotk-ai.ru', isPrimary: true }).run();
    seedProject(db, 'p2', 'other');
    expect(addressOwner(db, 'www.sfotk-ai.ru', { forProjectId: 'p2' }).kind).toBe(
      'platform-namespace',
    );
  });

  /**
   * ROADMAP §9.3: `<сервис>.<проект>.<домен платформы>` — выводимый адрес
   * не-primary web/static-сервиса. Занять его было нельзя и раньше (вся зона
   * закрыта), но общий отказ «сюда нельзя» отправил бы владельца искать
   * несуществующий конфликт вместо конкретного сервиса.
   */
  describe('выводимый адрес сервиса (§9.3)', () => {
    function seedService(
      name: string,
      overrides: Partial<typeof services.$inferInsert> = {},
    ): void {
      db.insert(services)
        .values({
          projectId: 'p1',
          serverId: 'local',
          name,
          runtime: 'node',
          role: 'web',
          serviceName: `fd-shop-${name}`,
          ...overrides,
        })
        .run();
    }

    it('называет сервис и его проект', () => {
      seedService('api');
      const owner = addressOwner(db, 'api.shop.sfotk-ai.ru');
      expect(owner.kind).toBe('platform-address');
      expect(owner.projectName).toBe('shop');
      expect(owner.serviceName).toBe('api');
      expect(owner.reason).toMatch(/сервиса «api»/);
    });

    it('воркер адреса не получает — его имя в зоне не занято ничем конкретным', () => {
      seedService('queue', { role: 'worker', runtime: 'python' });
      // Общий запрет пространства имён остаётся: это по-прежнему НЕ «free».
      expect(addressOwner(db, 'queue.shop.sfotk-ai.ru').kind).toBe('platform-namespace');
    });

    it('сервис с таким именем в ДРУГОМ проекте на это имя не претендует', () => {
      seedProject(db, 'p2', 'other');
      seedService('api', { projectId: 'p2', serviceName: 'fd-other-api' });
      expect(addressOwner(db, 'api.shop.sfotk-ai.ru').kind).toBe('platform-namespace');
    });

    it('три метки под доменом платформы — по-прежнему просто запрещённое имя', () => {
      seedService('api');
      expect(addressOwner(db, 'v2.api.shop.sfotk-ai.ru').kind).toBe('platform-namespace');
    });
  });

  it('имя, привязанное ДО правила, объясняется как занятое проектом, а не как запрещённое', () => {
    // Иначе владелец не поймёт, что именно отвязывать, чтобы освободить адрес.
    db.insert(domains)
      .values({ projectId: 'p1', domain: 'random.sfotk-ai.ru', isPrimary: true })
      .run();
    const owner = addressOwner(db, 'random.sfotk-ai.ru', { forProjectId: 'p2' });
    expect(owner.kind).toBe('custom-domain');
    expect(owner.projectName).toBe('shop');
  });
});

describe('addressOwner — привязанное вручную', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    setSetting(db, 'platform_domain', 'sfotk-ai.ru');
    seedProject(db, 'p1', 'shop');
    seedProject(db, 'p2', 'blog');
  });

  it('домен другого проекта из таблицы domains', () => {
    db.insert(domains).values({ projectId: 'p1', domain: 'example.com', isPrimary: true }).run();
    const owner = addressOwner(db, 'example.com', { forProjectId: 'p2' });
    expect(owner.kind).toBe('custom-domain');
    expect(owner.projectId).toBe('p1');
    expect(owner.reason).toMatch(/«shop»/);
  });

  it('свой собственный домен назван своим', () => {
    db.insert(domains).values({ projectId: 'p1', domain: 'example.com', isPrimary: true }).run();
    expect(addressOwner(db, 'example.com', { forProjectId: 'p1' }).reason).toMatch(
      /к этому проекту/,
    );
  });

  it('legacy-домен на строке проекта тоже занят', () => {
    seedProject(db, 'p3', 'legacy', 'old.example.com');
    expect(addressOwner(db, 'old.example.com').kind).toBe('custom-domain');
  });

  it('домен отдельного сервиса занят, но собственный сервис не считается конфликтом', () => {
    const svc = db
      .insert(services)
      .values({
        projectId: 'p1',
        serverId: 'local',
        name: 'admin',
        runtime: 'node',
        serviceName: 'fd-shop-admin',
        domain: 'admin.example.com',
      })
      .returning({ id: services.id })
      .get();

    expect(addressOwner(db, 'admin.example.com').kind).toBe('service-domain');
    expect(addressOwner(db, 'admin.example.com', { excludeServiceId: svc.id }).kind).toBe('free');
  });
});

describe('addressOwner — платформенный домен не задан', () => {
  it('без домена платформы системных адресов нет и всё свободно', () => {
    const db = makeDb();
    expect(addressOwner(db, 'anything.example.com').kind).toBe('free');
  });

  it('голый IP в platform_domain не создаёт пространства имён', () => {
    const db = makeDb();
    setSetting(db, 'platform_domain', '203.0.113.10');
    expect(addressOwner(db, 'x.203.0.113.10').kind).toBe('free');
  });
});

describe('platformAddressConflict — имя проекта это адрес', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    setSetting(db, 'platform_domain', 'sfotk-ai.ru');
    setSetting(db, 'admin_domain', 'frostdeploy.sfotk-ai.ru');
  });

  it('свободное имя конфликта не даёт', () => {
    expect(platformAddressConflict(db, 'shop', 'local')).toBeNull();
  });

  it('имя, чей выводимый адрес уже привязан к другому проекту, отклоняется', () => {
    seedProject(db, 'p1', 'shop');
    db.insert(domains)
      .values({ projectId: 'p1', domain: 'blog.sfotk-ai.ru', isPrimary: true })
      .run();
    const clash = platformAddressConflict(db, 'blog', 'local');
    expect(clash?.kind).toBe('custom-domain');
  });

  it('без домена платформы выводить нечего', () => {
    const fresh = makeDb();
    expect(platformAddressConflict(fresh, 'shop', 'local')).toBeNull();
  });
});

/**
 * Смена домена платформы: платформенные адреса ВСЕХ проектов переезжают разом,
 * и любой из них может приземлиться на имя, которое в новой зоне уже кем-то
 * занято. Дедупликация в `collectServerSites` работает внутри проекта, поэтому
 * такой дубль раньше попадал в конфиг Caddy двумя маршрутами на один хост —
 * выигрывал первый по порядку, молча. Скан считает это ДО записи настройки.
 */
describe('platformDomainConflicts — смена домена платформы', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    setSetting(db, 'platform_domain', 'obrazz-ai.ru');
    setSetting(db, 'admin_domain', 'frostdeploy.obrazz-ai.ru');
  });

  it('будущий платформенный адрес, уже привязанный к другому проекту', () => {
    seedProject(db, 'p1', 'shop');
    seedProject(db, 'p2', 'landing');
    db.insert(domains)
      .values({ projectId: 'p2', domain: 'shop.creative-solution.ru', isPrimary: true })
      .run();

    const conflicts = platformDomainConflicts(db, 'creative-solution.ru');

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.address).toBe('shop.creative-solution.ru');
    expect(conflicts[0]!.projectName).toBe('shop');
    expect(conflicts[0]!.owner.kind).toBe('custom-domain');
    expect(conflicts[0]!.owner.projectName).toBe('landing');
  });

  it('апекс нового домена под лендингом владельца — не конфликт', () => {
    seedProject(db, 'p1', 'shop');
    seedProject(db, 'p2', 'landing');
    db.insert(domains)
      .values({ projectId: 'p2', domain: 'creative-solution.ru', isPrimary: true })
      .run();

    expect(platformDomainConflicts(db, 'creative-solution.ru')).toEqual([]);
  });

  it('проект, уже владеющий будущим своим адресом, сам себе не конфликт', () => {
    seedProject(db, 'p1', 'shop');
    db.insert(domains)
      .values({ projectId: 'p1', domain: 'shop.creative-solution.ru', isPrimary: true })
      .run();

    expect(platformDomainConflicts(db, 'creative-solution.ru')).toEqual([]);
  });

  it('домен отдельного сервиса чужого проекта тоже конфликт', () => {
    seedProject(db, 'p1', 'api');
    seedProject(db, 'p2', 'landing');
    db.insert(services)
      .values({
        projectId: 'p2',
        serverId: 'local',
        name: 'admin',
        runtime: 'node',
        serviceName: 'fd-landing-admin',
        domain: 'api.creative-solution.ru',
      })
      .run();

    const conflicts = platformDomainConflicts(db, 'creative-solution.ru');
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.owner.kind).toBe('service-domain');
  });

  /**
   * `frostdeploy` не входит в RESERVED_PROJECT_NAMES (там cms/admin/panel/www):
   * при создании проекта его ловит platformAddressConflict, потому что имя
   * упирается в ТЕКУЩИЙ адрес панели. Но если панель раньше стояла не на
   * `frostdeploy.<апекс>`, такое имя могло быть создано законно — и переезд на
   * апексный домен отдал бы проекту адрес панели. Маршрут панели он не отберёт
   * (системные рендерятся первыми), зато сам молча останется без адреса.
   */
  it('имя проекта, упирающееся в будущий адрес панели', () => {
    setSetting(db, 'platform_domain', 'deploy.obrazz-ai.ru');
    setSetting(db, 'admin_domain', 'deploy.obrazz-ai.ru');
    seedProject(db, 'p1', 'frostdeploy');

    const conflicts = platformDomainConflicts(db, 'creative-solution.ru');
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.address).toBe('frostdeploy.creative-solution.ru');
    expect(conflicts[0]!.owner.kind).toBe('panel');
  });

  it('имя проекта, упирающееся в будущий адрес портала', () => {
    setSetting(db, 'platform_domain', 'deploy.obrazz-ai.ru');
    // `cms` зарезервировано для новых проектов, но строка в базе может быть
    // старше правила — скан обязан её увидеть.
    db.insert(projects)
      .values({
        id: 'p9',
        name: 'cms',
        serverId: 'local',
        repoUrl: 'https://github.com/x/y',
        kind: 'static',
        baseDir: '/srv/frostdeploy/cms',
        serviceName: 'fd-cms',
        status: 'active',
      })
      .run();

    const conflicts = platformDomainConflicts(db, 'creative-solution.ru');
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.owner.kind).toBe('portal');
  });

  it('домен не меняется — конфликтов нет по определению', () => {
    seedProject(db, 'p1', 'shop');
    db.insert(domains)
      .values({ projectId: 'p1', domain: 'shop.obrazz-ai.ru', isPrimary: true })
      .run();

    expect(platformDomainConflicts(db, 'obrazz-ai.ru')).toEqual([]);
  });

  it('голый IP не создаёт платформенных адресов, значит и конфликтов', () => {
    seedProject(db, 'p1', 'shop');
    expect(platformDomainConflicts(db, '203.0.113.10')).toEqual([]);
  });
});

/**
 * PLT-F22: домен платформы принадлежит серверу, значит и пространство имён у
 * каждого сервера своё. Реестр обязан знать ВСЕ зоны, а не одну общую
 * настройку, — иначе имя в чужой зоне выглядит свободным, владелец
 * привязывает его руками, и платформа тут же начинает выдавать его сама.
 */
describe('реестр адресов знает зону каждого сервера (PLT-F22)', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    setSetting(db, 'platform_domain', 'sfotk-ai.ru');
    db.insert(servers)
      .values({
        id: 'srv-b',
        name: 'stand-157',
        host: '157.0.0.1',
        status: 'online',
        platformDomain: 'freim.work',
      })
      .run();
  });

  it('чужая зона тоже закрыта: имя под доменом второго сервера не привязать', () => {
    const owner = addressOwner(db, 'anything.freim.work');
    expect(owner.kind).not.toBe('free');
  });

  it('адрес объясняется проектом ИЗ ЭТОЙ зоны, а не одноимённым с другого сервера', () => {
    // Имена проектов уникальны на сервер (uq_projects_server_name), поэтому
    // `shop` может существовать на обоих — и это разные адреса.
    seedProject(db, 'p-local', 'shop');
    db.insert(projects)
      .values({
        id: 'p-b',
        name: 'shop',
        serverId: 'srv-b',
        repoUrl: 'https://github.com/x/y',
        kind: 'static',
        baseDir: '/srv/frostdeploy/shop',
        serviceName: 'fd-shop',
        status: 'active',
      })
      .run();

    const inB = addressOwner(db, 'shop.freim.work');
    expect(inB.kind).toBe('platform-address');
    expect(inB.kind === 'platform-address' && inB.projectId).toBe('p-b');

    const inLocal = addressOwner(db, 'shop.sfotk-ai.ru');
    expect(inLocal.kind === 'platform-address' && inLocal.projectId).toBe('p-local');
  });

  it('имя, занятое на одном сервере, свободно на другом — зоны разные', () => {
    seedProject(db, 'p-local', 'shop');

    // В своей зоне имя занято существующим проектом — это настоящий конфликт.
    const clash = platformAddressConflict(db, 'shop', 'local');
    expect(clash?.kind).toBe('platform-address');

    // А на втором сервере то же имя свободно: его адрес будет
    // shop.freim.work, и он ничей. Ровно это и чинит PLT-F22 — до него оба
    // проекта целились в один адрес.
    expect(platformAddressConflict(db, 'shop', 'srv-b')).toBeNull();
  });

  it('чужой домен, привязанный в зоне второго сервера, ловится при создании проекта', () => {
    seedProject(db, 'p-other', 'other');
    db.insert(domains)
      .values({ projectId: 'p-other', domain: 'blog.freim.work', isPrimary: true })
      .run();

    // Проект `blog` на 157 получил бы адрес blog.freim.work — уже занятый.
    const clash = platformAddressConflict(db, 'blog', 'srv-b');
    expect(clash?.kind).toBe('custom-domain');
    // А на панельном сервере это имя свободно: там другая зона.
    expect(platformAddressConflict(db, 'blog', 'local')).toBeNull();
  });

  it('вложенные зоны разбираются по самой длинной', () => {
    db.update(servers)
      .set({ platformDomain: 'stand.sfotk-ai.ru' })
      .where(eq(servers.id, 'srv-b'))
      .run();
    seedProject(db, 'p-b', 'shop', null);
    db.update(projects).set({ serverId: 'srv-b' }).where(eq(projects.id, 'p-b')).run();

    const owner = addressOwner(db, 'shop.stand.sfotk-ai.ru');
    expect(owner.kind).toBe('platform-address');
    expect(owner.kind === 'platform-address' && owner.projectId).toBe('p-b');
  });
});
