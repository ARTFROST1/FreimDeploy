/**
 * PUT /api/settings — смена домена платформы.
 *
 * Домен платформы — не одна строка в настройках, а корень трёх выводимых
 * адресов: панели (`admin_domain`, иначе он сам), портала (`cms.<домен>`) и
 * платформенного адреса КАЖДОГО проекта (`<имя>.<домен>`). До этих тестов
 * `PUT /` писал ровно присланный ключ и перекатывал конфиг Caddy только на
 * локальном сервере, поэтому смена домена оставляла за собой три следа:
 *
 *   - панель обещала переезд («Получатся адреса: frostdeploy.<новый>…» в
 *     ui/src/pages/platform-settings.tsx) и не переезжала — `admin_domain`
 *     оставался на старом домене;
 *   - удалённые серверы держали маршруты, которых больше нет в базе, а новые
 *     платформенные адреса не отвечали вообще (инвариант 1, docs/DOMAINS.md);
 *   - `siteUrl` клиентов портала — единственная хранимая копия платформенного
 *     адреса — протухала молча.
 *
 * Плюс сама смена ничем не проверялась: выводимый адрес проекта мог приземлиться
 * на чужой привязанный домен, и в конфиг уходили два маршрута на один хост.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { eq } from 'drizzle-orm';
import { servers, projects, domains } from '@fd/db';
import type { DbClient } from '@fd/db';
import { setSetting, getSetting, setEncryptedSetting } from '../../services/settings-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

// Применение конфига на живом Caddy проверяется в caddy-service.test.ts; здесь
// важно только КОМУ оно адресовано, поэтому сам вызов заглушён, а всё
// остальное (panelDomainSite, platformAddress, реестр адресов) — настоящее.
vi.mock('../../services/caddy-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../services/caddy-service.js')>(
    '../../services/caddy-service.js',
  );
  return { ...actual, applyServerCaddyConfig: vi.fn(async () => {}) };
});

// Сама сверка вебхука с GitHub проверяется в github-app-webhook-sync.test.ts;
// здесь важно, КОГДА маршрут её зовёт и куда кладёт исход.
vi.mock('../../services/github-app-webhook-sync.js', () => ({
  reconcileGithubAppWebhook: vi.fn(async () => ({
    status: 'updated',
    from: 'https://frostdeploy.freim.work/api/webhooks/github-app',
    to: 'https://panel.freim.work/api/webhooks/github-app',
    mtlsBlocked: false,
  })),
}));

const { applyServerCaddyConfig } = await import('../../services/caddy-service.js');
const { reconcileGithubAppWebhook } = await import('../../services/github-app-webhook-sync.js');
const settingsRouter = (await import('../settings.js')).default;

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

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

/**
 * Локальный сервер заводит миграция 0005 (`localsrv00000001`, name='local'),
 * а `getLocalServer` берёт первый isLocal — так что вставлять свой здесь не
 * нужно и вредно: получилось бы два локальных сервера, и панель поехала бы не
 * на тот.
 */
const LOCAL_ID = 'localsrv00000001';

function seedProject(db: DbClient, id: string, name: string) {
  db.insert(projects)
    .values({
      id,
      name,
      serverId: LOCAL_ID,
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      baseDir: `/srv/frostdeploy/${name}`,
      serviceName: `fd-${name}`,
      status: 'active',
    })
    .run();
}

interface DomainMove {
  panelDomain: string | null;
  panelMoved: boolean;
  caddyFailed: Array<{ serverId: string; error: string }>;
  caddySkipped: string | null;
  portal: { updated: number; skipped: number; failed: unknown[]; unavailable: string | null };
  githubAppWebhook: { status: string };
  serverZones: Array<{ serverName: string; from: string; to: string; ip: string | null }>;
}

async function put(app: ReturnType<typeof makeApp>, body: Record<string, string>) {
  const res = await app.request('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as {
    success: boolean;
    data?: { domainMove?: DomainMove; githubAppWebhook?: { status: string } };
    error?: { code: string; message: string };
  };
  return { res, json };
}

describe('PUT /api/settings — переезд панели вместе с доменом платформы', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    vi.mocked(applyServerCaddyConfig).mockClear();
  });

  it('переносит панель, когда её адрес был выведен из старого домена', async () => {
    setSetting(db, 'platform_domain', 'obrazz-ai.ru');
    setSetting(db, 'admin_domain', 'frostdeploy.obrazz-ai.ru');

    const { res, json } = await put(makeApp(db), { platform_domain: 'creative-solution.ru' });

    expect(res.status).toBe(200);
    expect(getSetting(db, 'admin_domain')).toBe('frostdeploy.creative-solution.ru');
    expect(json.data!.domainMove!.panelMoved).toBe(true);
    expect(json.data!.domainMove!.panelDomain).toBe('frostdeploy.creative-solution.ru');
  });

  it('переносит панель, стоявшую на самом домене платформы (домен-поддомен)', async () => {
    setSetting(db, 'platform_domain', 'deploy.obrazz-ai.ru');
    setSetting(db, 'admin_domain', 'deploy.obrazz-ai.ru');

    await put(makeApp(db), { platform_domain: 'creative-solution.ru' });

    expect(getSetting(db, 'admin_domain')).toBe('frostdeploy.creative-solution.ru');
  });

  it('задаёт адрес панели, когда его не было вовсе', async () => {
    setSetting(db, 'platform_domain', 'obrazz-ai.ru');

    await put(makeApp(db), { platform_domain: 'creative-solution.ru' });

    expect(getSetting(db, 'admin_domain')).toBe('frostdeploy.creative-solution.ru');
  });

  /**
   * Владелец мог увести панель на адрес, к домену платформы отношения не
   * имеющий. Молча переселить её оттуда — значит снять панель с адреса, который
   * человек выбрал сам, и он об этом узнает, только потеряв доступ.
   */
  it('панель на постороннем адресе остаётся на месте, и об этом сказано', async () => {
    setSetting(db, 'platform_domain', 'obrazz-ai.ru');
    setSetting(db, 'admin_domain', 'panel.example.org');

    const { json } = await put(makeApp(db), { platform_domain: 'creative-solution.ru' });

    expect(getSetting(db, 'admin_domain')).toBe('panel.example.org');
    expect(json.data!.domainMove!.panelMoved).toBe(false);
    expect(json.data!.domainMove!.panelDomain).toBe('panel.example.org');
  });

  it('admin_domain, присланный в том же запросе, побеждает автоперенос', async () => {
    setSetting(db, 'platform_domain', 'obrazz-ai.ru');
    setSetting(db, 'admin_domain', 'frostdeploy.obrazz-ai.ru');

    await put(makeApp(db), {
      platform_domain: 'creative-solution.ru',
      admin_domain: 'my-panel.creative-solution.ru',
    });

    expect(getSetting(db, 'admin_domain')).toBe('my-panel.creative-solution.ru');
  });

  it('голый IP в домене платформы адрес панели не выдумывает', async () => {
    setSetting(db, 'platform_domain', 'obrazz-ai.ru');
    setSetting(db, 'admin_domain', 'frostdeploy.obrazz-ai.ru');

    await put(makeApp(db), { platform_domain: '203.0.113.10' });

    expect(getSetting(db, 'admin_domain')).toBe('frostdeploy.obrazz-ai.ru');
  });
});

describe('PUT /api/settings — конфликт адресов при смене домена', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    setSetting(db, 'platform_domain', 'obrazz-ai.ru');
    setSetting(db, 'admin_domain', 'frostdeploy.obrazz-ai.ru');
    vi.mocked(applyServerCaddyConfig).mockClear();
  });

  it('409 и ни одной записи, когда будущий адрес проекта уже кем-то занят', async () => {
    seedProject(db, 'p1', 'shop');
    seedProject(db, 'p2', 'landing');
    db.insert(domains)
      .values({ projectId: 'p2', domain: 'shop.creative-solution.ru', isPrimary: true })
      .run();

    const { res, json } = await put(makeApp(db), { platform_domain: 'creative-solution.ru' });

    expect(res.status).toBe(409);
    expect(json.error!.code).toBe('PLATFORM_DOMAIN_CONFLICT');
    expect(json.error!.message).toContain('shop.creative-solution.ru');
    // Ничего не записано и ничего не применено — состояние ровно как было.
    expect(getSetting(db, 'platform_domain')).toBe('obrazz-ai.ru');
    expect(getSetting(db, 'admin_domain')).toBe('frostdeploy.obrazz-ai.ru');
    expect(applyServerCaddyConfig).not.toHaveBeenCalled();
  });

  it('апекс нового домена под лендингом владельца конфликтом не считается', async () => {
    seedProject(db, 'p1', 'shop');
    seedProject(db, 'p2', 'landing');
    db.insert(domains)
      .values({ projectId: 'p2', domain: 'creative-solution.ru', isPrimary: true })
      .run();

    const { res } = await put(makeApp(db), { platform_domain: 'creative-solution.ru' });

    expect(res.status).toBe(200);
    expect(getSetting(db, 'platform_domain')).toBe('creative-solution.ru');
  });
});

describe('PUT /api/settings — конфиг Caddy на всех серверах', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    db.insert(servers)
      .values({ id: 'remote', name: 'client', host: '10.0.0.2', isLocal: false, status: 'online' })
      .run();
    setSetting(db, 'platform_domain', 'obrazz-ai.ru');
    setSetting(db, 'admin_domain', 'frostdeploy.obrazz-ai.ru');
    vi.mocked(applyServerCaddyConfig).mockClear();
  });

  /**
   * Платформенный адрес выводится из домена платформы, значит смена домена
   * меняет адреса на КАЖДОМ сервере. Раньше перекатывался только локальный, и
   * на удалённом оставался маршрут, которого нет в базе, — ровно то, что
   * запрещает инвариант 1.
   */
  it('смена домена платформы перекатывает конфиг каждому серверу', async () => {
    await put(makeApp(db), { platform_domain: 'creative-solution.ru' });

    const targets = vi.mocked(applyServerCaddyConfig).mock.calls.map((call) => call[1]);
    expect(targets).toContain(LOCAL_ID);
    expect(targets).toContain('remote');
  });

  it('локальный сервер идёт первым — панель переезжает раньше сайтов', async () => {
    await put(makeApp(db), { platform_domain: 'creative-solution.ru' });

    expect(vi.mocked(applyServerCaddyConfig).mock.calls[0]![1]).toBe(LOCAL_ID);
  });

  it('смена только адреса панели трогает лишь локальный сервер', async () => {
    await put(makeApp(db), { admin_domain: 'panel.obrazz-ai.ru' });

    const targets = vi.mocked(applyServerCaddyConfig).mock.calls.map((call) => call[1]);
    expect(targets).toEqual([LOCAL_ID]);
  });

  it('сбой на удалённом сервере не отменяет смену домена, а попадает в отчёт', async () => {
    vi.mocked(applyServerCaddyConfig).mockImplementation(async (_db, serverId) => {
      if (serverId === 'remote') throw new Error('ssh: connection refused');
    });

    const { res, json } = await put(makeApp(db), { platform_domain: 'creative-solution.ru' });

    expect(res.status).toBe(200);
    expect(getSetting(db, 'platform_domain')).toBe('creative-solution.ru');
    expect(json.data!.domainMove!.caddyFailed).toEqual([
      { serverId: 'remote', error: 'ssh: connection refused' },
    ]);
  });
});

describe('PUT /api/settings — siteUrl клиентов портала', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    setSetting(db, 'platform_domain', 'obrazz-ai.ru');
    setSetting(db, 'admin_domain', 'frostdeploy.obrazz-ai.ru');
    setEncryptedSetting(db, 'portal_admin_token', 'tok-123');
    vi.mocked(applyServerCaddyConfig).mockClear();
  });

  it('переселяет сайт клиента на новый платформенный адрес', async () => {
    seedProject(db, 'p1', 'shop');
    const patches: Array<{ url: string; body: unknown }> = [];
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/admin/clients')) {
          return new Response(
            JSON.stringify({
              success: true,
              data: [
                {
                  id: 'c1',
                  email: 'c1@example.com',
                  frostdeployProjectId: 'p1',
                  siteUrl: 'https://shop.obrazz-ai.ru',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        patches.push({ url, body: JSON.parse(String(init!.body)) });
        return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
      });

    try {
      const { json } = await put(makeApp(db), { platform_domain: 'creative-solution.ru' });

      expect(json.data!.domainMove!.portal.updated).toBe(1);
      expect(patches).toHaveLength(1);
      expect(patches[0]!.url).toContain('/admin/clients/c1/site-url');
      expect(patches[0]!.body).toEqual({ siteUrl: 'https://shop.creative-solution.ru' });
    } finally {
      spy.mockRestore();
    }
  });

  it('выключенный портал не мешает сменить домен', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    try {
      const { res, json } = await put(makeApp(db), { platform_domain: 'creative-solution.ru' });

      expect(res.status).toBe(200);
      expect(getSetting(db, 'platform_domain')).toBe('creative-solution.ru');
      expect(json.data!.domainMove!.portal.unavailable).toBe('CMS_UNAVAILABLE');
    } finally {
      spy.mockRestore();
    }
  });

  it('смена только адреса панели портал не трогает', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    try {
      const { json } = await put(makeApp(db), { admin_domain: 'panel.obrazz-ai.ru' });

      expect(json.data!.domainMove).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

/**
 * ROADMAP §8.0. Адрес вебхука GitHub App зашит в само приложение при его
 * создании (`buildAppManifest`), а домен панели потом меняется. Панель теперь
 * переводит вебхук сама — и обязана делать это на ОБОИХ путях смены домена.
 * Инцидент 203.31.40.195 случился как раз на втором: менялся только адрес
 * панели, и про App там не было ни слова.
 */
describe('PUT /api/settings — вебхук GitHub App вслед за доменом (§8.0)', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    vi.mocked(applyServerCaddyConfig).mockClear();
    vi.mocked(reconcileGithubAppWebhook).mockClear();
    setSetting(db, 'platform_domain', 'obrazz-ai.ru');
  });

  it('смена домена платформы: сверка запущена, её исход — в отчёте о переезде', async () => {
    const { json } = await put(makeApp(db), { platform_domain: 'creative-solution.ru' });

    expect(reconcileGithubAppWebhook).toHaveBeenCalledTimes(1);
    expect(vi.mocked(reconcileGithubAppWebhook).mock.calls[0]![1]).toBe('domain-change');
    expect(json.data!.domainMove!.githubAppWebhook).toMatchObject({ status: 'updated' });
  });

  it('смена ТОЛЬКО адреса панели — тоже сверка (путь инцидента 203.31.40.195)', async () => {
    setSetting(db, 'platform_domain', 'freim.work');
    setSetting(db, 'admin_domain', 'frostdeploy.freim.work');

    const { json } = await put(makeApp(db), { admin_domain: 'panel.freim.work' });

    expect(reconcileGithubAppWebhook).toHaveBeenCalledTimes(1);
    expect(json.data!.githubAppWebhook).toMatchObject({ status: 'updated' });
  });

  it('адрес панели переслан тем же значением — в GitHub не ходим', async () => {
    setSetting(db, 'platform_domain', 'freim.work');
    setSetting(db, 'admin_domain', 'panel.freim.work');

    const { json } = await put(makeApp(db), { admin_domain: 'panel.freim.work' });

    expect(reconcileGithubAppWebhook).not.toHaveBeenCalled();
    expect(json.data!.githubAppWebhook).toBeUndefined();
  });
});

/**
 * PLT-F26. Зона добавленного сервера — производное от общего домена
 * (`<метка>.<домен>`), значит смена домена обязана тащить её за собой. Пока
 * этого не было, смена домена уводила панель, портал и сайты главного сервера
 * на новый домен, а сайты каждого добавленного молча оставались на старом:
 * парк раскалывался на два домена, и второй владелец мог как раз перестать
 * оплачивать.
 */
describe('PUT /api/settings — зоны серверов едут вслед за доменом', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    setSetting(db, 'platform_domain', 'sfotk-ai.ru');
    setSetting(db, 'admin_domain', 'frostdeploy.sfotk-ai.ru');
    vi.mocked(applyServerCaddyConfig).mockClear();
  });

  function seedRemote(id: string, name: string, domain: string | null, ip = '157.228.135.39') {
    db.insert(servers)
      .values({
        id,
        name,
        host: '10.0.0.2',
        isLocal: false,
        status: 'online',
        publicIp: ip,
        platformDomain: domain,
      })
      .run();
  }

  it('зона под старым доменом переезжает на новый', async () => {
    seedRemote('remote', 'stand-157', 's157.sfotk-ai.ru');

    const { json } = await put(makeApp(db), { platform_domain: 'freim.work' });

    const row = db.select().from(servers).where(eq(servers.id, 'remote')).get();
    expect(row!.platformDomain).toBe('s157.freim.work');
    expect(json.data!.domainMove!.serverZones).toEqual([
      {
        serverName: 'stand-157',
        from: 's157.sfotk-ai.ru',
        to: 's157.freim.work',
        ip: '157.228.135.39',
      },
    ]);
  });

  it('зона на постороннем домене остаётся на месте — её выбрал человек', async () => {
    seedRemote('remote', 'stand-157', 's157.example.org');

    await put(makeApp(db), { platform_domain: 'freim.work' });

    const row = db.select().from(servers).where(eq(servers.id, 'remote')).get();
    expect(row!.platformDomain).toBe('s157.example.org');
  });

  it('сервер без своей зоны не получает её при переезде', async () => {
    // Он живёт на общей настройке и поедет за ней сам; запись превратила бы
    // производное значение в зафиксированное.
    seedRemote('remote', 'stand-157', null);

    const { json } = await put(makeApp(db), { platform_domain: 'freim.work' });

    const row = db.select().from(servers).where(eq(servers.id, 'remote')).get();
    expect(row!.platformDomain).toBeNull();
    expect(json.data!.domainMove!.serverZones).toEqual([]);
  });

  /**
   * Зона переехала в базе и в конфиге Caddy, но wildcard у регистратора
   * панель завести не может. Не сказать об этом — значит оставить владельца с
   * «домен сменился, а половина парка не открывается».
   */
  it('переезд зоны попадает в отчёт вместе с IP для новой записи', async () => {
    seedRemote('remote', 'stand-157', 's157.sfotk-ai.ru', '203.0.113.9');

    const { json } = await put(makeApp(db), { platform_domain: 'freim.work' });

    expect(json.data!.domainMove!.serverZones[0]!.ip).toBe('203.0.113.9');
  });

  /**
   * Проверка конфликтов до правки считала адрес КАЖДОГО проекта как
   * `<имя>.<новый общий домен>` — включая проекты на серверах со своей зоной,
   * которые в эту зону не переезжают. Из-за этого панель отказывала в смене
   * домена, ссылаясь на конфликт, которого при этой смене не возникает.
   */
  it('проект чужой зоны не создаёт ложного конфликта в общей', async () => {
    seedRemote('remote', 'stand-157', 's157.example.org');
    db.insert(projects)
      .values({
        id: 'p-remote',
        name: 'shop',
        serverId: 'remote',
        repoUrl: 'https://github.com/x/y',
        kind: 'static',
        baseDir: '/srv/frostdeploy/shop',
        serviceName: 'fd-shop',
        status: 'active',
      })
      .run();
    // Имя `shop.freim.work` в новой общей зоне занято чужим доменом — но
    // проект `shop` живёт в зоне s157.example.org и никуда не едет.
    seedProject(db, 'p-local', 'blog');
    db.insert(domains)
      .values({ projectId: 'p-local', domain: 'shop.freim.work', isPrimary: true })
      .run();

    const { res } = await put(makeApp(db), { platform_domain: 'freim.work' });

    expect(res.status).toBe(200);
    expect(getSetting(db, 'platform_domain')).toBe('freim.work');
  });
});
