import { afterEach, describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects, domains, services } from '@fd/db';
import type { DbClient } from '@fd/db';
import { setSetting } from '../settings-service.js';
import {
  collectServerSites,
  panelDomainSite,
  portalDomainSite,
  suggestAdminDomain,
  platformAddress,
  projectAddresses,
  serverPlatformDomain,
  serviceAddress,
} from '../caddy-service.js';
import { renderCaddyConfig } from '../../pipeline/caddy-config.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedLocalServer(db: DbClient, id = 'local') {
  db.insert(servers)
    .values({ id, name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
}

/**
 * Inserts a project row AND its single backfilled 'app' service, mirroring
 * the Task 2 migration mapping (name='app', runtime derived from kind,
 * role='web', rootDir/outputDir/port/serviceName copied from the project).
 * Every collectServerSites test that predates Task 9 goes through this so a
 * legacy (single-service) project keeps producing the identical CaddySite[]
 * now that collectServerSites reads services instead of projects — the
 * legacy invariant this task must preserve.
 */
function seedProject(db: DbClient, project: typeof projects.$inferInsert & { id: string }): void {
  db.insert(projects).values(project).run();
  db.insert(services)
    .values({
      id: `${project.id}-app`,
      projectId: project.id,
      serverId: project.serverId,
      name: 'app',
      runtime: project.kind === 'static' ? 'static' : 'node',
      role: 'web',
      rootDir: project.rootDir ?? null,
      outputDir: project.outputDir ?? null,
      port: project.port ?? null,
      serviceName: project.serviceName,
      status: 'active',
    })
    .run();
}

// AUDIT / adoption: the panel serves its OWN domain through the same admin-API
// config as projects, so it survives project deploys and needs no Caddyfile.
describe('panelDomainSite', () => {
  let db: DbClient;
  const originalSecret = process.env.PANEL_PROXY_SECRET;
  beforeEach(() => {
    db = makeDb();
    delete process.env.PANEL_PROXY_SECRET;
  });

  afterEach(() => {
    if (originalSecret === undefined) delete process.env.PANEL_PROXY_SECRET;
    else process.env.PANEL_PROXY_SECRET = originalSecret;
  });

  it('returns a reverse-proxy site for a configured panel FQDN', () => {
    setSetting(db, 'admin_domain', 'panel.example.com');
    const site = panelDomainSite(db);
    expect(site).toMatchObject({ domain: 'panel.example.com', kind: 'node' });
    expect(site?.port).toBeGreaterThan(0);
  });

  it('prefers admin_domain over platform_domain', () => {
    setSetting(db, 'platform_domain', 'old.example.com');
    setSetting(db, 'admin_domain', 'panel.example.com');
    expect(panelDomainSite(db)?.domain).toBe('panel.example.com');
  });

  it('returns null for a bare IP (no domain to route)', () => {
    setSetting(db, 'platform_domain', '203.31.40.195');
    expect(panelDomainSite(db)).toBeNull();
  });

  it('returns null when no panel domain is set', () => {
    expect(panelDomainSite(db)).toBeNull();
  });

  it('adds the private hop credential only when a valid installation secret exists', () => {
    process.env.PANEL_PROXY_SECRET = 'a'.repeat(64);
    setSetting(db, 'admin_domain', 'panel.example.com');
    expect(panelDomainSite(db)?.proxyAuthToken).toBe('a'.repeat(64));
  });
});

// The client-CMS portal's fixed system route (doc/research/portal-domain-plan.md,
// variant A): cms.<platform_domain> → reverse_proxy 127.0.0.1:9100.
describe('portalDomainSite', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
  });

  it('returns a reverse-proxy site for cms.<platform domain> when a platform domain is set', () => {
    setSetting(db, 'platform_domain', 'example.com');
    const site = portalDomainSite(db);
    expect(site).toMatchObject({ domain: 'cms.example.com', kind: 'node', port: 9100 });
  });

  it('keys off platform_domain, ignoring admin_domain', () => {
    setSetting(db, 'platform_domain', 'example.com');
    setSetting(db, 'admin_domain', 'panel.example.com');
    expect(portalDomainSite(db)?.domain).toBe('cms.example.com');
  });

  it('returns null for a bare IP (no domain to route)', () => {
    setSetting(db, 'platform_domain', '203.31.40.195');
    expect(portalDomainSite(db)).toBeNull();
  });

  it('returns null when no platform domain is configured', () => {
    expect(portalDomainSite(db)).toBeNull();
  });
});

// Suggesting `frostdeploy.<platform>` unconditionally produced absurd names
// when the platform domain was already a dedicated subdomain — the admin who
// set deploy.example.com was offered frostdeploy.deploy.example.com.
describe('suggestAdminDomain', () => {
  it('prefixes an apex platform domain, leaving the apex free for projects', () => {
    expect(suggestAdminDomain('example.com')).toBe('frostdeploy.example.com');
  });

  it('treats a multi-part TLD as an apex', () => {
    expect(suggestAdminDomain('example.co.uk')).toBe('frostdeploy.example.co.uk');
  });

  it('suggests an already-dedicated subdomain as-is', () => {
    expect(suggestAdminDomain('deploy.example.com')).toBe('deploy.example.com');
  });

  it('returns null for a bare IP, empty and unset values', () => {
    expect(suggestAdminDomain('148.253.209.181')).toBeNull();
    expect(suggestAdminDomain('')).toBeNull();
    expect(suggestAdminDomain(null)).toBeNull();
    expect(suggestAdminDomain(undefined)).toBeNull();
  });
});

describe('collectServerSites — panel domain on the local server', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    seedLocalServer(db);
    setSetting(db, 'admin_domain', 'panel.example.com');
  });

  it('includes the panel domain among the local server sites', () => {
    const sites = collectServerSites(db, 'local');
    expect(sites.map((s) => s.domain)).toContain('panel.example.com');
  });

  it('keeps the panel route alongside a project site (deploy never drops it)', () => {
    seedProject(db, {
      id: 'p1',
      name: 'p1',
      serverId: 'local',
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      domain: 'site.example.com',
      baseDir: '/srv/p1',
      serviceName: 'fd-p1',
      status: 'active',
    });
    const domains = collectServerSites(db, 'local').map((s) => s.domain);
    expect(domains).toContain('site.example.com');
    expect(domains).toContain('panel.example.com');
  });

  it('does NOT add the panel route on a non-local server', () => {
    db.insert(servers)
      .values({ id: 'remote', name: 'r', host: '10.0.0.1', isLocal: false, status: 'online' })
      .run();
    expect(collectServerSites(db, 'remote').map((s) => s.domain)).not.toContain(
      'panel.example.com',
    );
  });
});

describe('collectServerSites — client-CMS portal route on the local server', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    seedLocalServer(db);
  });

  it('includes cms.<platform domain> once a platform domain is configured', () => {
    setSetting(db, 'platform_domain', 'example.com');
    expect(collectServerSites(db, 'local').map((s) => s.domain)).toContain('cms.example.com');
  });

  it('does NOT include a portal route when no platform domain is configured', () => {
    const domains = collectServerSites(db, 'local').map((s) => s.domain);
    expect(domains.some((d) => d.startsWith('cms.'))).toBe(false);
  });

  it('does NOT add the portal route on a non-local server', () => {
    setSetting(db, 'platform_domain', 'example.com');
    db.insert(servers)
      .values({ id: 'remote', name: 'r', host: '10.0.0.1', isLocal: false, status: 'online' })
      .run();
    expect(collectServerSites(db, 'remote').map((s) => s.domain)).not.toContain('cms.example.com');
  });

  it('coexists with the panel route (deploy never drops either)', () => {
    setSetting(db, 'platform_domain', 'example.com');
    setSetting(db, 'admin_domain', 'panel.example.com');
    const domains = collectServerSites(db, 'local').map((s) => s.domain);
    expect(domains).toContain('panel.example.com');
    expect(domains).toContain('cms.example.com');
  });

  // QA F-37: приоритет развёрнут. Раньше проект, занявший системное имя,
  // ВЫТЕСНЯЛ системный маршрут — для панели это означало снять с неё проверку
  // клиентского сертификата. Привязать такое имя больше нельзя, но строки,
  // появившиеся до правила, обязаны проигрывать, а не выигрывать.
  it('the portal route wins over a project that claims cms.<platform domain>', () => {
    setSetting(db, 'platform_domain', 'example.com');
    seedProject(db, {
      id: 'p1',
      name: 'cms',
      serverId: 'local',
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      domain: 'cms.example.com',
      baseDir: '/srv/cms',
      serviceName: 'fd-cms',
      status: 'active',
    });
    const sites = collectServerSites(db, 'local');
    const cmsSites = sites.filter((s) => s.domain === 'cms.example.com');
    expect(cmsSites).toHaveLength(1);
    // The portal's reverse_proxy to 127.0.0.1:9100, not the project's file_server.
    expect(cmsSites[0]).toMatchObject({ kind: 'node', port: 9100 });
  });

  it('the panel route wins over a project that claims the panel domain', () => {
    setSetting(db, 'platform_domain', 'example.com');
    setSetting(db, 'admin_domain', 'frostdeploy.example.com');
    seedProject(db, {
      id: 'p1',
      name: 'takeover',
      serverId: 'local',
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      domain: 'frostdeploy.example.com',
      baseDir: '/srv/takeover',
      serviceName: 'fd-takeover',
      status: 'active',
    });
    const sites = collectServerSites(db, 'local');
    const panelSites = sites.filter((s) => s.domain === 'frostdeploy.example.com');
    expect(panelSites).toHaveLength(1);
    expect(panelSites[0]?.kind).toBe('node');
    // …and it is the FIRST route, so Caddy's terminal match cannot be shadowed.
    expect(sites[0]?.domain).toBe('frostdeploy.example.com');
  });
});

// A node project with port=null must never reach renderCaddyConfig — it
// throws on a node site with no port (`node site <domain> has no port`).
// Two cases land here: a worker-role service (Task 1.4), which intentionally
// never allocates a port and per spec §8 is never routed, and a node project
// that was created but never successfully deployed. Neither has anything to
// reverse-proxy to (AUDIT: worker deploy failing the proxy step post-healthcheck).
describe('collectServerSites — node project with no port (worker / never-deployed)', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    seedLocalServer(db);
    setSetting(db, 'platform_domain', 'example.com');
  });

  it('skips the portless node project entirely and keeps the normal one', () => {
    seedProject(db, {
      id: 'worker1',
      name: 'bot',
      serverId: 'local',
      repoUrl: 'https://github.com/x/y',
      kind: 'node',
      port: null,
      baseDir: '/srv/bot',
      serviceName: 'fd-bot',
      status: 'active',
    });
    seedProject(db, {
      id: 'web1',
      name: 'shop',
      serverId: 'local',
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      baseDir: '/srv/shop',
      serviceName: 'fd-shop',
      status: 'active',
    });

    const sites = collectServerSites(db, 'local');
    const domains = sites.map((s) => s.domain);
    expect(domains).not.toContain('bot.example.com');
    expect(domains).toContain('shop.example.com');
    // No route at all for the worker — neither platform address nor anything else.
    expect(sites.some((s) => s.domain.startsWith('bot.'))).toBe(false);

    // The whole point: rendering the resulting site list must not throw the
    // "node site has no port" error a portless node site would trigger.
    expect(() => renderCaddyConfig(sites)).not.toThrow();
  });
});

// A project created with no domain deployed successfully to no address at all:
// Caddy had nothing to route and the UI had no URL to show. The address is now
// derived from the project name rather than stored, so it cannot drift.
describe('platformAddress', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    seedLocalServer(db);
  });

  it('derives the address from the project name', () => {
    setSetting(db, 'platform_domain', 'obrazz-ai.ru');
    expect(platformAddress(db, 'shop', 'local')).toBe('shop.obrazz-ai.ru');
  });

  it('returns null for a bare IP platform domain', () => {
    setSetting(db, 'platform_domain', '148.253.209.181');
    expect(platformAddress(db, 'shop', 'local')).toBeNull();
  });

  it('returns null when no platform domain is configured', () => {
    expect(platformAddress(db, 'shop', 'local')).toBeNull();
  });
});

/**
 * PLT-F22, живой прогон 2026-09-03. Платформенный адрес выводился из ОДНОЙ
 * настройки на всю установку, поэтому проект на втором сервере получал имя,
 * A-запись которого указывает на первый: панель показывала «Активен» и
 * ссылку, отдающую ошибку TLS. Домен теперь принадлежит серверу.
 */
describe('serverPlatformDomain — домен принадлежит серверу (PLT-F22)', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    seedLocalServer(db);
    db.insert(servers)
      .values({ id: 'srv-b', name: 'stand-157', host: '157.0.0.1', status: 'online' })
      .run();
    setSetting(db, 'platform_domain', 'sfotk-ai.ru');
  });

  it('сервер без своего домена берёт общую настройку — прежнее поведение', () => {
    expect(serverPlatformDomain(db, 'srv-b')).toBe('sfotk-ai.ru');
    expect(platformAddress(db, 'shop', 'srv-b')).toBe('shop.sfotk-ai.ru');
  });

  it('сервер со своим доменом выводит адрес из НЕГО, а не из общей настройки', () => {
    db.update(servers).set({ platformDomain: 'freim.work' }).where(eq(servers.id, 'srv-b')).run();

    expect(platformAddress(db, 'shop', 'srv-b')).toBe('shop.freim.work');
    // Соседний сервер не затронут — иначе один домен снова стал бы общим.
    expect(platformAddress(db, 'shop', 'local')).toBe('shop.sfotk-ai.ru');
  });

  it('адрес не-primary сервиса тоже уходит на домен своего сервера', () => {
    db.update(servers).set({ platformDomain: 'freim.work' }).where(eq(servers.id, 'srv-b')).run();

    expect(serviceAddress(db, 'shop', 'api', 'srv-b')).toBe('api.shop.freim.work');
    expect(serviceAddress(db, 'shop', 'api', 'local')).toBe('api.shop.sfotk-ai.ru');
  });

  it('мусор в колонке сервера не подставляется — падаем на общую настройку', () => {
    // Голый IP роутить нельзя: сертификат на него не выпустят. Правило то же,
    // что у общей настройки, и проверяется тем же isRoutableDomain.
    db.update(servers)
      .set({ platformDomain: '157.228.135.39' })
      .where(eq(servers.id, 'srv-b'))
      .run();

    expect(serverPlatformDomain(db, 'srv-b')).toBe('sfotk-ai.ru');
  });

  it('несуществующий сервер не роняет вывод, а даёт общую настройку', () => {
    expect(platformAddress(db, 'shop', 'no-such-server')).toBe('shop.sfotk-ai.ru');
  });
});

describe('projectAddresses', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    seedLocalServer(db);
    setSetting(db, 'platform_domain', 'obrazz-ai.ru');
    db.insert(projects)
      .values({
        id: 'p1',
        name: 'shop',
        serverId: 'local',
        repoUrl: 'https://github.com/x/y',
        kind: 'static',
        baseDir: '/srv/frostdeploy/shop',
        serviceName: 'fd-shop',
        status: 'active',
      })
      .run();
  });

  const addDomain = (domain: string, isPrimary = false) =>
    db.insert(domains).values({ projectId: 'p1', domain, isPrimary }).run();

  it('gives the platform address even with no custom domain', () => {
    expect(projectAddresses(db, { id: 'p1', name: 'shop' })).toEqual(['shop.obrazz-ai.ru']);
  });

  it('keeps the platform address alongside custom domains', () => {
    addDomain('adyggis.ru', true);
    addDomain('www.adyggis.ru');
    expect(projectAddresses(db, { id: 'p1', name: 'shop' })).toEqual([
      'shop.obrazz-ai.ru',
      'adyggis.ru',
      'www.adyggis.ru',
    ]);
  });

  it('lists the primary custom domain first', () => {
    addDomain('www.adyggis.ru');
    addDomain('adyggis.ru', true);
    expect(projectAddresses(db, { id: 'p1', name: 'shop' })[1]).toBe('adyggis.ru');
  });

  it('does not repeat a custom domain equal to the platform address', () => {
    addDomain('shop.obrazz-ai.ru', true);
    expect(projectAddresses(db, { id: 'p1', name: 'shop' })).toEqual(['shop.obrazz-ai.ru']);
  });

  // F-9 (task П5 ревью, fix-wave 1): a non-primary web/static service routes
  // ONLY through its own `services.domain` (collectServerSites' own rule) —
  // before this fix, projectAddresses never saw that domain at all, so
  // traffic-service.ts's daily aggregation, the certificates endpoint, and
  // the redirect-target/dns-verify allowlists in routes/projects.ts all
  // silently ignored it.
  it("includes a non-primary web service's own domain", () => {
    db.insert(services)
      .values({
        id: 'svc-admin',
        projectId: 'p1',
        serverId: 'local',
        name: 'admin',
        runtime: 'node',
        role: 'web',
        serviceName: 'fd-shop-admin',
        domain: 'admin.shop.example',
      })
      .run();

    expect(projectAddresses(db, { id: 'p1', name: 'shop' })).toEqual([
      'shop.obrazz-ai.ru',
      'admin.shop.example',
    ]);
  });

  it('excludes a worker service even if it somehow carries a domain (defence in depth)', () => {
    db.insert(services)
      .values({
        id: 'svc-worker',
        projectId: 'p1',
        serverId: 'local',
        name: 'worker',
        runtime: 'node',
        role: 'worker',
        serviceName: 'fd-shop-worker',
        domain: 'worker.shop.example',
      })
      .run();

    expect(projectAddresses(db, { id: 'p1', name: 'shop' })).toEqual(['shop.obrazz-ai.ru']);
  });

  it('deduplicates a service domain equal to the platform address', () => {
    db.insert(services)
      .values({
        id: 'svc-web',
        projectId: 'p1',
        serverId: 'local',
        name: 'web',
        runtime: 'static',
        role: 'web',
        serviceName: 'fd-shop-web',
        domain: 'shop.obrazz-ai.ru',
      })
      .run();

    expect(projectAddresses(db, { id: 'p1', name: 'shop' })).toEqual(['shop.obrazz-ai.ru']);
  });
});

// Rows predating the domains table keep their domain on the project row. Reading
// only the table would have dropped an existing site off its own domain on the
// next deploy.
describe('customDomains — legacy project.domain', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    seedLocalServer(db);
    setSetting(db, 'platform_domain', 'obrazz-ai.ru');
    seedProject(db, {
      id: 'p1',
      name: 'shop',
      serverId: 'local',
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      domain: 'legacy.example.com',
      baseDir: '/srv/frostdeploy/shop',
      serviceName: 'fd-shop',
      status: 'active',
    });
  });

  it('still serves a domain held only on the project row', () => {
    expect(collectServerSites(db, 'local').map((s) => s.domain)).toContain('legacy.example.com');
  });

  it('serves it alongside the derived platform address', () => {
    const served = collectServerSites(db, 'local').map((s) => s.domain);
    expect(served).toContain('shop.obrazz-ai.ru');
    expect(served).toContain('legacy.example.com');
  });

  it('does not duplicate it when the domains table holds it too', () => {
    db.insert(domains)
      .values({ projectId: 'p1', domain: 'legacy.example.com', isPrimary: true })
      .run();
    const served = collectServerSites(db, 'local').map((s) => s.domain);
    expect(served.filter((d) => d === 'legacy.example.com')).toHaveLength(1);
  });
});

// Task 9 (spec §8): collectServerSites now reads `services` (join projects
// for name/baseDir/caddyExtra) instead of `projects` directly. A legacy
// project — backfilled to exactly one 'app' service (Task 2) — must still
// yield the byte-identical CaddySite[] the old project-based code produced.
describe('collectServerSites — legacy invariant (Task 9)', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    // A non-local ("owner") server: isLocal=false means collectServerSites
    // never injects the panel/portal routes, so these assertions can check
    // the exact CaddySite[] the project's own service(s) produce.
    db.insert(servers)
      .values({ id: 'local', name: 'srv', host: '10.0.0.1', isLocal: false, status: 'online' })
      .run();
    setSetting(db, 'platform_domain', 'example.com');
  });

  it('a backfilled single-service project yields the same shape as before: platform + custom domain, static root, caddyExtra', () => {
    seedProject(db, {
      id: 'p1',
      name: 'shop',
      serverId: 'local',
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      domain: 'shop.custom.com',
      baseDir: '/srv/shop',
      rootDir: 'apps/web',
      outputDir: 'build',
      caddyExtra: '[{"handler":"headers"}]',
      serviceName: 'fd-shop',
      status: 'active',
    });

    const sites = collectServerSites(db, 'local');
    expect(sites).toEqual([
      {
        domain: 'shop.example.com',
        kind: 'static',
        port: null,
        staticRoot: '/srv/shop/current/apps/web/build',
        extraRoutes: [{ handler: 'headers' }],
        // Единственное отличие формы от «как было» (21.09.2026): у проекта
        // ЕСТЬ привязанный домен ниже, поэтому платформенный адрес — его
        // технический дубликат и закрыт от поиска. Ключ появляется только
        // здесь: строка привязанного домена остаётся байт-в-байт прежней.
        noindex: true,
      },
      {
        domain: 'shop.custom.com',
        kind: 'static',
        port: null,
        staticRoot: '/srv/shop/current/apps/web/build',
        extraRoutes: [{ handler: 'headers' }],
      },
    ]);
  });

  it('a backfilled node project keeps kind=node and its allocated port', () => {
    seedProject(db, {
      id: 'p1',
      name: 'api',
      serverId: 'local',
      repoUrl: 'https://github.com/x/y',
      kind: 'node',
      port: 4301,
      baseDir: '/srv/api',
      serviceName: 'fd-api',
      status: 'active',
    });

    const sites = collectServerSites(db, 'local');
    expect(sites).toEqual([
      {
        domain: 'api.example.com',
        kind: 'node',
        port: 4301,
        staticRoot: null,
        extraRoutes: null,
      },
    ]);
  });
});

// Multi-service routing (spec §8, D-P2-4): only the primary service gets the
// platform address + project-level domains; a non-primary web/static service
// routes only on its own `services.domain`; workers never route regardless of
// position. Primary — первый web/static в порядке `serviceResolveOrder`
// (`sort_order` из `services[]` файла, затем `created_at`, `rowid`), правило —
// общий `pickPrimaryOf`; инвариант 19 карты docs/map/pipeline.md. Строки ниже
// заводятся без `sortOrder`, то есть все с дефолтным 0 — порядок падает на
// `created_at`/`rowid`, ровно как до появления колонки. Файловый порядок
// проверяется в `primary-service.test.ts`.
describe('collectServerSites — multi-service routing (Task 9)', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    db.insert(servers)
      .values({ id: 'local', name: 'srv', host: '10.0.0.1', isLocal: false, status: 'online' })
      .run();
    setSetting(db, 'platform_domain', 'example.com');
    db.insert(projects)
      .values({
        id: 'p1',
        name: 'app',
        serverId: 'local',
        repoUrl: 'https://github.com/x/y',
        kind: 'node',
        baseDir: '/srv/app',
        serviceName: 'fd-app',
        status: 'active',
      })
      .run();
  });

  it('routes only the primary node-web service; the python worker gets no route', () => {
    db.insert(services)
      .values([
        {
          id: 'web',
          projectId: 'p1',
          serverId: 'local',
          name: 'web',
          runtime: 'node',
          role: 'web',
          port: 4400,
          serviceName: 'fd-app-web',
          status: 'active',
        },
        {
          id: 'worker',
          projectId: 'p1',
          serverId: 'local',
          name: 'worker',
          runtime: 'python',
          role: 'worker',
          port: null,
          serviceName: 'fd-app-worker',
          status: 'active',
        },
      ])
      .run();

    const sites = collectServerSites(db, 'local');
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({ domain: 'app.example.com', kind: 'node', port: 4400 });
  });

  it('gives a second web service with its own domain a route of its own', () => {
    db.insert(services)
      .values([
        {
          id: 'web',
          projectId: 'p1',
          serverId: 'local',
          name: 'web',
          runtime: 'node',
          role: 'web',
          port: 4400,
          serviceName: 'fd-app-web',
          status: 'active',
        },
        {
          id: 'api',
          projectId: 'p1',
          serverId: 'local',
          name: 'api',
          runtime: 'node',
          role: 'web',
          port: 4401,
          domain: 'api.custom.com',
          serviceName: 'fd-app-api',
          status: 'active',
        },
      ])
      .run();

    const sites = collectServerSites(db, 'local');
    const byDomain = new Map(sites.map((s) => [s.domain, s]));
    expect(byDomain.get('app.example.com')).toMatchObject({ kind: 'node', port: 4400 });
    expect(byDomain.get('api.custom.com')).toMatchObject({ kind: 'node', port: 4401 });
    // ROADMAP §9.3: свой домен ДОБАВЛЯЕТСЯ к выводимому поддомену сервиса, а
    // не заменяет его — та же модель, что у проекта (платформенный адрес —
    // гарантия, свой домен — добавка).
    expect(byDomain.get('api.app.example.com')).toMatchObject({ kind: 'node', port: 4401 });
    // Платформенный адрес ПРОЕКТА не-primary сервису по-прежнему не достаётся.
    expect(sites).toHaveLength(3);
  });

  it('не-primary web-сервис без своего домена получает выводимый поддомен (§9.3)', () => {
    db.insert(services)
      .values([
        {
          id: 'web',
          projectId: 'p1',
          serverId: 'local',
          name: 'web',
          runtime: 'node',
          role: 'web',
          port: 4400,
          serviceName: 'fd-app-web',
          status: 'active',
        },
        {
          id: 'api',
          projectId: 'p1',
          serverId: 'local',
          name: 'api',
          runtime: 'node',
          role: 'web',
          port: 4401,
          domain: null,
          serviceName: 'fd-app-api',
          status: 'active',
        },
      ])
      .run();

    // До §9.3 такой сервис не маршрутизировался НИГДЕ: он деплоился, слушал
    // порт и проходил healthcheck, но открыть его было нечем, пока владелец не
    // купит домен. Теперь у него есть платформенное имя.
    const sites = collectServerSites(db, 'local');
    expect(sites.map((s) => s.domain)).toEqual(['app.example.com', 'api.app.example.com']);
    expect(sites[1]).toMatchObject({ kind: 'node', port: 4401 });
  });

  it('воркер выводимого поддомена не получает — маршрутов у него нет вовсе (§9.3)', () => {
    db.insert(services)
      .values([
        {
          id: 'web',
          projectId: 'p1',
          serverId: 'local',
          name: 'web',
          runtime: 'node',
          role: 'web',
          port: 4400,
          serviceName: 'fd-app-web',
          status: 'active',
        },
        {
          id: 'worker',
          projectId: 'p1',
          serverId: 'local',
          name: 'queue',
          runtime: 'python',
          role: 'worker',
          port: null,
          serviceName: 'fd-app-queue',
          status: 'active',
        },
      ])
      .run();

    expect(collectServerSites(db, 'local').map((s) => s.domain)).toEqual(['app.example.com']);
  });

  it('без домена платформы выводить нечего — не-primary сервис остаётся без адреса (§9.3)', () => {
    setSetting(db, 'platform_domain', '203.0.113.10'); // голый IP
    db.insert(services)
      .values([
        {
          id: 'web',
          projectId: 'p1',
          serverId: 'local',
          name: 'web',
          runtime: 'node',
          role: 'web',
          port: 4400,
          serviceName: 'fd-app-web',
          status: 'active',
        },
        {
          id: 'api',
          projectId: 'p1',
          serverId: 'local',
          name: 'api',
          runtime: 'node',
          role: 'web',
          port: 4401,
          serviceName: 'fd-app-api',
          status: 'active',
        },
      ])
      .run();

    expect(collectServerSites(db, 'local')).toHaveLength(0);
  });

  it('places a static service in a subdirectory root under current/<rootDir>/<outputDir>', () => {
    db.insert(services)
      .values({
        id: 'web',
        projectId: 'p1',
        serverId: 'local',
        name: 'web',
        runtime: 'static',
        role: 'web',
        rootDir: 'packages/site',
        outputDir: 'dist',
        serviceName: 'fd-app-web',
        status: 'active',
      })
      .run();

    const sites = collectServerSites(db, 'local');
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({
      kind: 'static',
      staticRoot: '/srv/app/current/packages/site/dist',
    });
  });

  it('excludes a stopped service from routing even though its project is active', () => {
    db.insert(services)
      .values([
        {
          id: 'web',
          projectId: 'p1',
          serverId: 'local',
          name: 'web',
          runtime: 'node',
          role: 'web',
          port: 4400,
          serviceName: 'fd-app-web',
          status: 'stopped',
        },
        {
          id: 'api',
          projectId: 'p1',
          serverId: 'local',
          name: 'api',
          runtime: 'node',
          role: 'web',
          port: 4401,
          domain: 'api.custom.com',
          serviceName: 'fd-app-api',
          status: 'active',
        },
      ])
      .run();

    const sites = collectServerSites(db, 'local');
    // 'web' was the only static/web-eligible candidate ahead of it by
    // createdAt, but it's stopped and never enters the pool at all — 'api'
    // (also role=web) becomes primary and gets the platform address too.
    const byDomain = new Map(sites.map((s) => [s.domain, s]));
    expect(byDomain.has('app.example.com')).toBe(true);
    expect(byDomain.get('app.example.com')).toMatchObject({ port: 4401 });
    expect(byDomain.has('api.custom.com')).toBe(true);
  });

  // assets: the docroot must be read through the `current` symlink, exactly
  // like staticRootFor — otherwise activating a release would need a Caddy
  // reload and the route would point at a pruned release directory instead.
  it('resolves an assets root through current/ and hands it to the site', () => {
    db.insert(services)
      .values({
        id: 'web',
        projectId: 'p1',
        serverId: 'local',
        name: 'web',
        runtime: 'node',
        role: 'web',
        port: 4400,
        serviceName: 'fd-app-web',
        staticAssets: JSON.stringify({
          root: 'dist/client',
          paths: ['/_astro/*'],
          cacheControl: 'public, max-age=31536000, immutable',
          fallback: 'proxy',
        }),
        status: 'active',
      })
      .run();

    const sites = collectServerSites(db, 'local');
    expect(sites[0]!.assets).toEqual({
      root: '/srv/app/current/dist/client',
      paths: ['/_astro/*'],
      cacheControl: 'public, max-age=31536000, immutable',
      fallback: 'proxy',
    });
  });

  it("resolves the assets root under the service's rootDir in a monorepo", () => {
    db.insert(services)
      .values({
        id: 'web',
        projectId: 'p1',
        serverId: 'local',
        name: 'web',
        runtime: 'node',
        role: 'web',
        rootDir: 'website',
        port: 4400,
        serviceName: 'fd-app-web',
        staticAssets: JSON.stringify({ root: 'dist/client', paths: ['/_astro/*'] }),
        status: 'active',
      })
      .run();

    expect(collectServerSites(db, 'local')[0]!.assets).toMatchObject({
      root: '/srv/app/current/website/dist/client',
    });
  });

  // A key that is absent, not null: every site that declares nothing must
  // render the JSON it rendered before this field existed.
  it('omits the assets key entirely when the service declares none', () => {
    db.insert(services)
      .values({
        id: 'web',
        projectId: 'p1',
        serverId: 'local',
        name: 'web',
        runtime: 'node',
        role: 'web',
        port: 4400,
        serviceName: 'fd-app-web',
        status: 'active',
      })
      .run();

    expect('assets' in collectServerSites(db, 'local')[0]!).toBe(false);
  });

  // Rendering runs for every project on a server at once — one bad row must
  // cost that site its shortcut, not take routing down for the whole host.
  it('ignores an unparseable static_assets value instead of throwing', () => {
    db.insert(services)
      .values({
        id: 'web',
        projectId: 'p1',
        serverId: 'local',
        name: 'web',
        runtime: 'node',
        role: 'web',
        port: 4400,
        serviceName: 'fd-app-web',
        staticAssets: '{not json',
        status: 'active',
      })
      .run();

    const sites = collectServerSites(db, 'local');
    expect(sites).toHaveLength(1);
    expect('assets' in sites[0]!).toBe(false);
  });

  it('routes nothing for a stopped project even if a service row is not itself stopped', () => {
    db.update(projects).set({ status: 'stopped' }).where(eq(projects.id, 'p1')).run();
    db.insert(services)
      .values({
        id: 'web',
        projectId: 'p1',
        serverId: 'local',
        name: 'web',
        runtime: 'node',
        role: 'web',
        port: 4400,
        serviceName: 'fd-app-web',
        status: 'active',
      })
      .run();

    const sites = collectServerSites(db, 'local');
    expect(sites.some((s) => s.domain === 'app.example.com')).toBe(false);
  });
});

// CMS-F3 (2026-08-17): blanket X-Frame-Options: DENY убивал iframe редактора
// CMS-портала. Сайты проекта с выданным CMS-клиентом (portal_api_key_hash)
// получают frameAncestors с origin портала; всем остальным — прежний DENY.
describe('collectServerSites — frameAncestors для сайтов с CMS-клиентом', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    seedLocalServer(db);
  });

  function seedShop(id: string, name: string, extra: Partial<typeof projects.$inferInsert> = {}) {
    seedProject(db, {
      id,
      name,
      serverId: 'local',
      repoUrl: `https://github.com/x/${name}`,
      kind: 'static',
      baseDir: `/srv/frostdeploy/${name}`,
      serviceName: `fd-${name}`,
      status: 'active',
      ...extra,
    });
  }

  it('проект с portal-ключом получает origin портала на всех адресах, без ключа — нет', () => {
    setSetting(db, 'platform_domain', 'example.com');
    seedShop('p1', 'shop', { portalApiKeyHash: 'somehash' });
    seedShop('p2', 'plain');
    db.insert(domains).values({ id: 'd1', projectId: 'p1', domain: 'shop.ru' }).run();

    const sites = collectServerSites(db, 'local');
    const expected = ['https://cms.example.com'];
    expect(sites.find((s) => s.domain === 'shop.example.com')?.frameAncestors).toEqual(expected);
    expect(sites.find((s) => s.domain === 'shop.ru')?.frameAncestors).toEqual(expected);
    expect(sites.find((s) => s.domain === 'plain.example.com')?.frameAncestors).toBeUndefined();
  });

  it('без маршрутизируемого портала (bare-IP платформа) ключ не ставится никому', () => {
    setSetting(db, 'platform_domain', '203.0.113.7');
    seedShop('p1', 'shop', { portalApiKeyHash: 'somehash' });
    db.insert(domains).values({ id: 'd1', projectId: 'p1', domain: 'shop.ru' }).run();

    const sites = collectServerSites(db, 'local');
    expect(sites.every((s) => s.frameAncestors === undefined)).toBe(true);
  });
});

/**
 * Дедупликация имён хостов МЕЖДУ проектами.
 *
 * `seen` внутри flatMap схлопывает дубли только внутри одного проекта, а имя
 * хоста уникально на весь сервер: маршруты Caddy терминальны и матчатся по
 * порядку, поэтому два маршрута на один хост — это не «оба работают», а
 * «выигрывает первый, второй сайт молча без адреса». Появиться такая пара
 * может при смене домена платформы: выводимый адрес проекта приземляется на
 * имя, которое кто-то уже привязал руками (см. platformDomainConflicts).
 *
 * Выводимый адрес приоритетнее: он — гарантия платформы, а привязанный домен
 * виден в панели и отвязывается одной кнопкой.
 */
describe('collectServerSites — конфликт имён между проектами', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    db.insert(servers)
      .values({ id: 'local', name: 'srv', host: '10.0.0.1', isLocal: false, status: 'online' })
      .run();
    setSetting(db, 'platform_domain', 'example.com');
  });

  it('чужой привязанный домен не вытесняет выводимый адрес проекта', () => {
    seedProject(db, {
      id: 'p1',
      name: 'shop',
      serverId: 'local',
      repoUrl: 'https://github.com/x/y',
      kind: 'node',
      port: 3001,
      baseDir: '/srv/shop',
      serviceName: 'fd-shop',
      status: 'active',
    });
    seedProject(db, {
      id: 'p2',
      name: 'landing',
      serverId: 'local',
      repoUrl: 'https://github.com/x/z',
      kind: 'node',
      port: 3002,
      baseDir: '/srv/landing',
      serviceName: 'fd-landing',
      status: 'active',
    });
    db.insert(domains)
      .values({ projectId: 'p2', domain: 'shop.example.com', isPrimary: true })
      .run();

    const sites = collectServerSites(db, 'local');
    const shopRoutes = sites.filter((s) => s.domain === 'shop.example.com');

    expect(shopRoutes).toHaveLength(1);
    expect(shopRoutes[0]!.port).toBe(3001); // проект shop, а не landing
    // landing при этом не исчезает — у него остаётся свой выводимый адрес.
    expect(sites.map((s) => s.domain)).toContain('landing.example.com');
  });

  it('один и тот же привязанный домен у двух проектов даёт один маршрут', () => {
    seedProject(db, {
      id: 'p1',
      name: 'alpha',
      serverId: 'local',
      repoUrl: 'https://github.com/x/y',
      kind: 'node',
      port: 3001,
      domain: 'shared.example.org',
      baseDir: '/srv/alpha',
      serviceName: 'fd-alpha',
      status: 'active',
    });
    seedProject(db, {
      id: 'p2',
      name: 'beta',
      serverId: 'local',
      repoUrl: 'https://github.com/x/z',
      kind: 'node',
      port: 3002,
      domain: 'shared.example.org',
      baseDir: '/srv/beta',
      serviceName: 'fd-beta',
      status: 'active',
    });

    const sites = collectServerSites(db, 'local');
    expect(sites.filter((s) => s.domain === 'shared.example.org')).toHaveLength(1);
  });
});

/**
 * Платформенный домен — обычный домен второго уровня, и он вполне может быть
 * адресом одного из сайтов той же установки. Тогда выводимые адреса проектов
 * выглядят для поиска поддоменами ЭТОГО сайта: боевой случай
 * creative-solution.ru (21.09.2026) — Яндекс прислал «найдены поддомены
 * сайта», перечислив `les-mubles.creative-solution.ru`.
 *
 * Правило — про дубликат, а не про имя хоста: закрываем технический адрес
 * только у сайта, у которого есть настоящий дом.
 */
describe('collectServerSites — выводимые адреса закрыты от поиска (§3.66)', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    db.insert(servers)
      .values({ id: 'local', name: 'srv', host: '10.0.0.1', isLocal: false, status: 'online' })
      .run();
    setSetting(db, 'platform_domain', 'creative-solution.ru');
  });

  function seedSite(id: string, name: string): void {
    seedProject(db, {
      id,
      name,
      serverId: 'local',
      repoUrl: 'https://github.com/x/y',
      kind: 'node',
      port: 3001,
      baseDir: `/srv/${name}`,
      serviceName: `fd-${name}`,
      status: 'active',
    });
  }

  const byHost = (sites: ReturnType<typeof collectServerSites>, host: string) =>
    sites.find((s) => s.domain === host);

  it('есть свой домен → платформенный адрес закрыт, сам домен открыт', () => {
    seedSite('p1', 'les-mubles');
    db.insert(domains).values({ projectId: 'p1', domain: 'les-mubles.ru', isPrimary: true }).run();

    const sites = collectServerSites(db, 'local');

    expect(byHost(sites, 'les-mubles.creative-solution.ru')?.noindex).toBe(true);
    // Домен клиента индексировать НАДО — в этом весь смысл сайта.
    expect(byHost(sites, 'les-mubles.ru')?.noindex).toBeUndefined();
  });

  it('своего домена нет → платформенный адрес и ЕСТЬ адрес сайта, он открыт', () => {
    seedSite('p1', 'lonely');

    const sites = collectServerSites(db, 'local');

    expect(byHost(sites, 'lonely.creative-solution.ru')?.noindex).toBeUndefined();
  });

  it('домен-редирект домом не считается: он никуда не ведёт, кроме как обратно', () => {
    seedSite('p1', 'shop');
    db.insert(domains)
      .values({
        projectId: 'p1',
        domain: 'old-shop.ru',
        isPrimary: false,
        redirectTo: 'shop.creative-solution.ru',
      })
      .run();

    const sites = collectServerSites(db, 'local');

    expect(byHost(sites, 'shop.creative-solution.ru')?.noindex).toBeUndefined();
  });

  it('привязка домена закрывает адрес сама: та же функция, другое состояние БД', () => {
    seedSite('p1', 'shop');
    expect(byHost(collectServerSites(db, 'local'), 'shop.creative-solution.ru')?.noindex).toBe(
      undefined,
    );

    db.insert(domains).values({ projectId: 'p1', domain: 'shop.ru', isPrimary: true }).run();

    expect(byHost(collectServerSites(db, 'local'), 'shop.creative-solution.ru')?.noindex).toBe(
      true,
    );
  });
});

describe('системные хосты закрыты от поиска безусловно (§3.66)', () => {
  it('панель и портал несут noindex и без единого проекта', () => {
    const db = makeDb();
    db.insert(servers)
      .values({ id: 'local', name: 'srv', host: '127.0.0.1', isLocal: true, status: 'online' })
      .run();
    setSetting(db, 'platform_domain', 'creative-solution.ru');
    setSetting(db, 'admin_domain', 'panel.creative-solution.ru');

    const sites = collectServerSites(db, 'local');

    expect(sites.find((s) => s.domain === 'panel.creative-solution.ru')?.noindex).toBe(true);
    expect(sites.find((s) => s.domain === 'cms.creative-solution.ru')?.noindex).toBe(true);
  });
});
