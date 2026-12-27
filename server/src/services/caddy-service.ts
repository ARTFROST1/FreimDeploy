import { eq, and, ne } from 'drizzle-orm';
import {
  isRoutableDomain,
  suggestAdminDomain,
  DEFAULT_REDIRECT_STATUS,
  parseStoredAssets,
  pickPrimaryOf,
  type ResolvedAssets,
} from '@fd/shared';
import { projects, servers, domains, services, serviceResolveOrder } from '@fd/db';
import type { DbClient } from '@fd/db';
import { getExecutor, type PrivateKeyResolver } from '../lib/executor/index.js';
import { getSetting } from './settings-service.js';
import { isPanelMtlsActive } from './mtls-service.js';
import { markProxyAuthReady, panelProxySecret } from '../security/proxy-auth.js';
import {
  renderCaddyConfig,
  applyCaddyConfig,
  parseExtraRoutes,
  type CaddySite,
} from '../pipeline/caddy-config.js';

// isRoutableDomain / suggestAdminDomain переехали в @fd/shared — то же правило
// нужно панели, чтобы мастер настройки показывал адреса, которые получатся из
// введённого домена (QA F-08). Реэкспорт сохраняет прежний путь импорта:
// server/src/routes/settings.ts берёт suggestAdminDomain отсюда.
export { suggestAdminDomain };

/** The panel port the reverse-proxy should target (its own API/UI). */
function panelPort(): number {
  return Number(process.env.PORT) || 9000;
}

/**
 * The client-CMS portal's fixed port. Matches PORTAL_PORT in
 * scripts/dist/install-portal.sh — the portal is a separate process/systemd unit
 * from the panel, always bound to 127.0.0.1:9100.
 */
function portalPort(): number {
  return 9100;
}

/**
 * The panel's OWN domain, if configured as a real FQDN (not an IP). We serve
 * the panel on this domain through the same admin-API config as the projects,
 * so setting it needs no /etc/caddy write and survives Caddy restarts under
 * --resume. admin_domain wins over platform_domain (which may be a bare IP).
 */
export function panelDomainSite(db: DbClient): CaddySite | null {
  const domain = getSetting(db, 'admin_domain') || getSetting(db, 'platform_domain') || '';
  if (!isRoutableDomain(domain)) return null; // no domain / bare IP → nothing to route
  const proxyAuthToken = panelProxySecret();
  return {
    domain: domain.trim(),
    kind: 'node', // reverse_proxy to the panel process
    port: panelPort(),
    staticRoot: null,
    extraRoutes: null,
    // mTLS on the panel host only — never on project or portal hosts, which must
    // stay reachable from arbitrary client devices. Opt-in, and gated on the
    // certificate material actually being present: see mtls-service.
    requireClientCert: isPanelMtlsActive(db),
    // Админку во фрейм не пускаем никому — здесь живёт сессия оператора.
    systemHost: true,
    // И в поиск тоже: форма входа в чужую панель управления не имеет никакой
    // поисковой ценности и является готовой мишенью. В отличие от сайтов
    // проектов, здесь условий нет — системный хост техничен ВСЕГДА.
    noindex: true,
    ...(proxyAuthToken ? { proxyAuthToken } : {}),
  };
}

/**
 * The client-CMS portal's system route: `cms.<platform domain>` → reverse_proxy
 * 127.0.0.1:9100 (variant A of doc/research/portal-domain-plan.md). Unlike the
 * panel's own route, this always keys off platform_domain, never admin_domain —
 * the portal is a fixed `cms.` subdomain of the platform's public domain, not
 * wherever the admin chose to put the panel itself.
 *
 * Safe to add even before the portal is installed on this host: with no
 * systemd unit listening on 9100, Caddy's reverse_proxy just answers 502 for
 * that host instead of routing nowhere — no different from any other project
 * route pointing at a stopped service. Applying this route eagerly (whenever a
 * platform domain exists) means installing the portal later needs no second
 * Caddy-config step.
 *
 * Caddy's reverse_proxy sets X-Forwarded-Proto (and -For, -Host) from the
 * inbound request scheme by default — no explicit header_up needed here — so
 * the portal's `secure` cookie (client-portal/src/routes/auth.ts, gated on
 * `x-forwarded-proto: https`) works the same way the panel's own session
 * cookie already does through this identical reverse_proxy shape.
 *
 * Returns null when there is nothing routable to derive from (no platform
 * domain / bare IP) — same rule as platformAddress() below.
 */
export function portalDomainSite(db: DbClient): CaddySite | null {
  const platform = (getSetting(db, 'platform_domain') ?? '').trim();
  if (!isRoutableDomain(platform)) return null;
  return {
    domain: `cms.${platform}`,
    kind: 'node',
    port: portalPort(),
    staticRoot: null,
    extraRoutes: null,
    // Редактор портала сам показывает чужие сайты во фрейме, но фреймить
    // ЕГО не должен никто: там сессия клиента и кнопки правки контента.
    systemHost: true,
    // `cms.<домен платформы>` — такой же поддомен в глазах поиска, как адреса
    // проектов, и такой же технический. Закрыт безусловно.
    noindex: true,
  };
}

/**
 * The address a project is always published under: `<name>.<platform domain>`.
 *
 * Derived, never stored. A stored copy can drift from the project name, can be
 * edited into something broken, and blurs the line between the address the
 * platform guarantees and the domains the owner brings. Deriving it means the
 * site keeps a working address no matter what happens to its custom domains —
 * the same guarantee a *.vercel.app address gives.
 *
 * Null when there is nothing to derive from: no platform domain, or a bare IP.
 * Requires a wildcard A record on the platform domain to actually resolve.
 */
export function platformAddress(
  db: DbClient,
  projectName: string,
  serverId: string,
): string | null {
  const platform = serverPlatformDomain(db, serverId);
  if (!platform) return null;
  return `${projectName}.${platform}`;
}

/**
 * Домен платформы КОНКРЕТНОГО сервера: своя колонка, иначе общая настройка.
 *
 * Появилось по PLT-F22 (живой прогон 2026-09-03). Платформенный адрес — это
 * обещание «сайт доступен, даже если владелец не привёл своего домена», и
 * держится оно на wildcard-записи, указывающей на КОНКРЕТНУЮ машину. Пока
 * домен был один на установку, проект на втором сервере получал имя, которое
 * DNS уводит на первый: панель показывала «Активен» и ссылку, отдающую ошибку
 * TLS.
 *
 * Падение на общую настройку — не «на всякий случай», а поведение по
 * умолчанию для установки из одного сервера: пока владелец не завёл серверу
 * свой домен, всё работает ровно как раньше, и миграция 0034 ничего не меняет
 * ни у кого.
 *
 * `serverId` ОБЯЗАТЕЛЕН и не имеет умолчания намеренно. Необязательный
 * параметр здесь означал бы, что забывший его вызывающий молча получает адрес
 * чужой машины — то есть ровно тот дефект, который эта функция и закрывает.
 */
export function serverPlatformDomain(db: DbClient, serverId: string): string {
  const row = db
    .select({ domain: servers.platformDomain })
    .from(servers)
    .where(eq(servers.id, serverId))
    .get();
  const own = (row?.domain ?? '').trim().toLowerCase();
  if (isRoutableDomain(own)) return own;
  const global = (getSetting(db, 'platform_domain') ?? '').trim().toLowerCase();
  return isRoutableDomain(global) ? global : '';
}

/**
 * Одна метка DNS. `serviceNameSchema` (`packages/shared/src/validators/service.ts`)
 * разрешает имя, кончающееся дефисом (`^[a-z0-9][a-z0-9-]*$`), а метка на
 * дефис кончаться не может — такое имя дало бы Caddy хост, за который никогда
 * не выпустят сертификат. Поэтому здесь ОТДЕЛЬНАЯ проверка, а не доверие
 * схеме: адрес мы выводим сами, значит и отвечать за его валидность нам.
 */
const DNS_LABEL_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i;

/**
 * Платформенный адрес НЕ-primary сервиса: `<сервис>.<проект>.<домен платформы>`
 * (ROADMAP §9.3, спека мультисервиса §14/Q2).
 *
 * До этого не-primary web/static-сервис маршрутизировался ТОЛЬКО через явно
 * заданный `services.domain`: пока владелец не купил домен, второй публичный
 * сервис проекта (типовой случай — `api` рядом с `web`) не отвечал нигде, хотя
 * деплоился, слушал порт и проходил healthcheck. Платформенный адрес проекта
 * решает ровно эту задачу для сайта — здесь то же самое на уровень ниже.
 *
 * Выводится, не хранится, как и `platformAddress` (docs/DOMAINS.md «The
 * model»): копия в базе разъехалась бы с именем сервиса. Отвечает `null`, если
 * выводить не из чего (домена платформы нет / это голый IP) или если имя не
 * годится в метку DNS.
 *
 * Столкнуться с чужим именем этот адрес не может: он лежит в `*.<домен
 * платформы>`, а туда нельзя привязать ни свой домен, ни `services.domain` —
 * реестр адресов отвергает всё пространство целиком
 * (`services/address-registry.ts`, инвариант 2). `addressOwner` знает и про
 * этот вид адреса — чтобы объяснение было «занято сервисом X проекта Y», а не
 * общее «нельзя в это пространство».
 */
export function serviceAddress(
  db: DbClient,
  projectName: string,
  serviceName: string,
  serverId: string,
): string | null {
  const platform = serverPlatformDomain(db, serverId);
  if (!platform) return null;
  if (!DNS_LABEL_RE.test(projectName) || !DNS_LABEL_RE.test(serviceName)) return null;
  return `${serviceName}.${projectName}.${platform}`;
}

/**
 * Every custom domain attached to a project, primary first.
 *
 * Reads the domains table AND projects.domain. A project used to hold its single
 * domain on the project row, and rows predating the domains table would silently
 * stop being served if only the table were consulted — an existing site would
 * drop off its own domain on the next deploy.
 */
export interface CustomDomain {
  domain: string;
  /** Target address when this domain redirects instead of serving the site. */
  redirectTo: string | null;
  redirectStatus: number;
}

export function customDomainRows(
  db: DbClient,
  project: { id: string; domain?: string | null },
): CustomDomain[] {
  const rows = db
    .select({
      domain: domains.domain,
      isPrimary: domains.isPrimary,
      redirectTo: domains.redirectTo,
      redirectStatus: domains.redirectStatus,
    })
    .from(domains)
    .where(eq(domains.projectId, project.id))
    .all()
    .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));

  const known = new Set(rows.map((row) => row.domain));
  const legacy = project.domain?.trim();
  const all =
    legacy && !known.has(legacy)
      ? [
          {
            domain: legacy,
            isPrimary: true,
            redirectTo: null,
            redirectStatus: DEFAULT_REDIRECT_STATUS,
          },
          ...rows,
        ]
      : rows;

  return all.map(({ domain, redirectTo, redirectStatus }) => ({
    domain,
    redirectTo: redirectTo ?? null,
    redirectStatus: redirectStatus ?? DEFAULT_REDIRECT_STATUS,
  }));
}

export function customDomains(
  db: DbClient,
  project: { id: string; domain?: string | null },
): string[] {
  return customDomainRows(db, project).map((row) => row.domain);
}

/**
 * Имена, на которые отвечает КАЖДЫЙ маршрутизируемый сервис проекта, — одно
 * правило на весь продукт.
 *
 * Для не-primary web/static-сервиса это выводимый `<сервис>.<проект>.<домен
 * платформы>` (ROADMAP §9.3) ПЛЮС его собственный `services.domain`, если
 * владелец его задал. Ровно та же пара, что у проекта: платформенный адрес —
 * гарантия, свой домен — добавка, а не замена. У primary выводимый поддомен
 * не заводится: у него уже есть `<проект>.<домен платформы>`, второе выводимое
 * имя было бы шумом.
 *
 * Воркеры не маршрутизируются никогда (спека §8) и `domain` держать не могут —
 * `createServiceSchema` отвергает worker+domain на записи; проверка runtime/role
 * здесь защита в глубину для строк, появившихся до той валидации.
 *
 * Порядок `svcs` — забота вызывающего: он обязан быть `serviceResolveOrder`,
 * иначе `primaryId` посчитан не тем правилом (инвариант 12).
 */
function serviceRouteHosts(
  db: DbClient,
  projectName: string,
  svcs: ServiceRow[],
  primaryId: string,
  serverId: string,
): Array<{ service: ServiceRow; hosts: string[] }> {
  const out: Array<{ service: ServiceRow; hosts: string[] }> = [];
  for (const s of svcs) {
    if (s.runtime !== 'static' && s.role !== 'web') continue;
    const hosts: string[] = [];
    if (s.id !== primaryId) {
      const derived = serviceAddress(db, projectName, s.name, serverId);
      if (derived) hosts.push(derived);
    }
    if (s.domain) hosts.push(s.domain);
    if (hosts.length > 0) out.push({ service: s, hosts });
  }
  return out;
}

/**
 * То же самое списком имён — для `projectAddresses`. Читает строки тем же
 * `serviceResolveOrder`, что и `collectServerSites`: разойдись они, панель
 * называла бы адресом одно, а Caddy обслуживал другое (инвариант 12).
 */
function serviceHostnames(
  db: DbClient,
  project: { id: string; name: string },
  serverId: string,
): string[] {
  const svcs = db
    .select()
    .from(services)
    .where(eq(services.projectId, project.id))
    .orderBy(...serviceResolveOrder)
    .all();
  if (svcs.length === 0) return [];
  return serviceRouteHosts(db, project.name, svcs, pickPrimaryService(svcs).id, serverId).flatMap(
    (entry) => entry.hosts,
  );
}

/**
 * Сервер проекта — по строке в базе, когда вызывающий его не передал.
 *
 * Нужен только `projectAddresses`: у него исторически широкий вход
 * (`{id, name, domain}`), и требовать от всех шести вызывающих ещё и
 * `serverId` значило бы переписать их все ради поля, которое лежит в той же
 * строке проекта. Читаем сами — но именно ЧИТАЕМ, а не подставляем умолчание.
 */
export function serverIdOfProject(db: DbClient, projectId: string): string {
  const row = db
    .select({ serverId: projects.serverId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  return row?.serverId ?? '';
}

/**
 * Every address the project answers on: platform address, project-level
 * custom domains, AND every non-primary service's own `domain` (F-9, task
 * П5 ревью — before this fix, a non-primary service's domain was invisible
 * here even though `collectServerSites` renders a real route AND a real
 * access-log file for it, so `traffic-service.ts`'s daily aggregation, the
 * certificates endpoint, and the redirect-target/dns-verify allowlists below
 * all silently ignored it).
 */
export function projectAddresses(
  db: DbClient,
  project: { id: string; name: string; domain?: string | null; serverId?: string },
): string[] {
  const serverId = project.serverId ?? serverIdOfProject(db, project.id);
  const platform = platformAddress(db, project.name, serverId);
  const custom = customDomains(db, project);
  const svcHosts = serviceHostnames(db, project, serverId);
  const all = platform ? [platform, ...custom, ...svcHosts] : [...custom, ...svcHosts];
  return [...new Set(all)];
}

type ServiceRow = typeof services.$inferSelect;

/**
 * The project's primary service (D-P2-4), over raw `services` rows.
 *
 * Правило выбора — НЕ своё: одна на весь продукт функция `pickPrimaryOf`
 * (`packages/shared/src/config/frostdeploy-config.ts`), та же, что зовёт
 * `pickPrimary` пайплайна. Раньше здесь лежала вторая копия того же `find`, и
 * копии обязаны были совпадать «по договорённости»; теперь совпадение —
 * следствие вызова.
 *
 * Обязательное условие правильного ответа — правильный ПОРЯДОК `svcs`:
 * `serviceResolveOrder` (`sort_order` из `frostdeploy.json`, затем
 * `created_at`, `rowid`). Отсортируешь иначе — получишь другой primary, чем
 * пайплайн, и платформенный адрес уедет на чужой порт молча.
 *
 * Only the primary gets the project's platform address, its domains-table
 * rows, its legacy `projects.domain`, and its `caddyExtra` — a non-primary
 * service routes only through its own `services.domain`. Exported so routes
 * (e.g. GET /:id/addresses in routes/projects.ts) that need the same "which
 * service is primary" answer reuse this instead of re-deriving it — the
 * inline version there used to drop the `?? svcs[0]!` fallback, so a
 * worker-only project (no static/web service at all) resolved no primary
 * instead of falling back like this function and the pipeline both do.
 */
export function pickPrimaryService(svcs: ServiceRow[]): ServiceRow {
  return pickPrimaryOf(svcs)!;
}

/**
 * A process service (node/python) with no allocated port has nothing to
 * route to — renderCaddyConfig throws on a node site with a null port, so
 * this is load-bearing, not cosmetic. Two cases land here: a worker-role
 * service (never allocates a port, spec §8: workers are not routed) and a
 * process service that was created but never successfully deployed. A
 * static service always routes (nothing to proxy to — it's served straight
 * off disk).
 */
function isRoutableService(s: ServiceRow): boolean {
  return s.runtime === 'static' || s.port !== null;
}

/**
 * Отвечает ли проект хоть на одном адресе — ТОТ ЖЕ ответ, которым
 * `collectServerSites` решает, заводить ли ему маршрут: те же три условия
 * (есть строки сервисов, они не остановлены, primary маршрутизируется) в том
 * же порядке.
 *
 * Нужен съёмке превью и иконки: без него панель считала публичным адресом
 * любое имя, которое ВЫВОДИТСЯ по правилу `<имя>.<домен платформы>`, — а
 * выводится оно и для воркера, у которого маршрута нет и никогда не будет.
 * На стенде так и вышло: `fd-test-worker` (единственный сервис, `role=worker`,
 * порта нет) отдавал по своему платформенному имени пустоту, съёмка падала,
 * проект уходил в шестичасовой откат и возвращался кандидатом — четыре запуска
 * браузера в сутки ради адреса, которого не существует.
 *
 * Отдельная копия условия здесь была бы ровно тем дефектом, который мы уже
 * ловили в этой подсистеме: два места расходятся во мнении, есть ли у проекта
 * адрес, и расхождение МОЛЧАЛИВОЕ. Поэтому ответ один и берётся отсюда —
 * из файла, который этот адрес и заводит.
 */
export function projectServesHttp(db: DbClient, projectId: string): boolean {
  const svcs = db
    .select()
    .from(services)
    .where(and(eq(services.projectId, projectId), ne(services.status, 'stopped')))
    .orderBy(...serviceResolveOrder)
    .all();
  if (svcs.length === 0) return false;
  return isRoutableService(pickPrimaryService(svcs));
}

function staticRootFor(baseDir: string, s: ServiceRow): string | null {
  if (s.runtime !== 'static') return null;
  return `${baseDir}/current${s.rootDir ? `/${s.rootDir}` : ''}/${s.outputDir ?? 'dist'}`;
}

/**
 * The `assets` block of a PROCESS service, with its docroot made absolute.
 *
 * Resolved through `current` for the same reason staticRootFor is (and it must
 * stay that way): the symlink is what lets activating a release change what is
 * served without reloading Caddy. An absolute release path would freeze the
 * route on one release and break the moment that release is pruned.
 *
 * Null for a static service — its whole outputDir is already served off disk by
 * file_server, so an assets block there is meaningless (the schema rejects it;
 * this is the second line of defence for a row that predates that or was
 * hand-edited).
 */
function assetsFor(baseDir: string, s: ServiceRow): (ResolvedAssets & { root: string }) | null {
  if (s.runtime === 'static') return null;
  const assets = parseStoredAssets(s.staticAssets);
  if (!assets) return null;
  return {
    ...assets,
    root: `${baseDir}/current${s.rootDir ? `/${s.rootDir}` : ''}/${assets.root}`,
  };
}

/**
 * Sites hosted on one server: every service belonging to a non-stopped
 * project on this server (excluding stopped services — a stopped project's
 * services never route even if some individual row isn't itself marked
 * stopped), plus — on the local/panel server — the panel's own domain and
 * the client-CMS portal's `cms.<platform_domain>` route. Including both here
 * means every apply (deploy, domain change, delete) preserves them, so a
 * project deploy never drops the panel or the portal off their own domains,
 * and a platform domain change (server/src/routes/settings.ts PUT /settings)
 * re-applies the portal route immediately, same as it already does for the
 * panel's.
 *
 * This route is only ever added for the LOCAL server, mirroring panelDomainSite
 * exactly — a remote deploy target never runs the portal, and this is also
 * where the "not coexist / FOREIGN_CADDY" gate already lives: on a foreign
 * Caddy the installer never enables the admin-API/--resume model in the first
 * place (scripts/dist/install.sh), so applyServerCaddyConfig either isn't reachable
 * the way this code assumes or the admin never points platform_domain at it —
 * same precondition the panel's own route already relies on.
 */
export function collectServerSites(db: DbClient, serverId: string): CaddySite[] {
  const rows = db
    .select()
    .from(projects)
    .where(and(eq(projects.serverId, serverId), ne(projects.status, 'stopped')))
    .all();

  // Denormalized services.serverId lets this query skip a join to projects.
  // Сортировка — общий `serviceResolveOrder` (после группирующего projectId),
  // чтобы группы ниже видели сервисы проекта в том же порядке разрешения, что
  // и пайплайн с `listServices`. Первым идёт `sort_order` — порядок
  // `services[]` из `frostdeploy.json`; до правки здесь был только `createdAt`,
  // и primary у Caddy выбирался по времени создания строки, а не по файлу:
  // так платформенный адрес InstaSlider 2026-09-01 отдавал JSON бэкенда вместо
  // страниц сайта, при зелёном деплое и пройденных healthcheck'ах.
  const serviceRows = rows.length
    ? db
        .select()
        .from(services)
        .where(and(eq(services.serverId, serverId), ne(services.status, 'stopped')))
        .orderBy(services.projectId, ...serviceResolveOrder)
        .all()
    : [];
  const servicesByProject = new Map<string, ServiceRow[]>();
  for (const s of serviceRows) {
    const list = servicesByProject.get(s.projectId);
    if (list) list.push(s);
    else servicesByProject.set(s.projectId, [s]);
  }

  // CMS-F3: origin портала для frame-ancestors сайтов с CMS-клиентом.
  // Считается один раз на весь проход; null — портал не маршрутизируется
  // (нет платформенного домена / bare IP), тогда ключ не ставится никому.
  const portalSite = portalDomainSite(db);
  const portalOrigin = portalSite ? `https://${portalSite.domain}` : null;

  /**
   * Имя хоста уникально на весь сервер, а `seen` внутри flatMap ниже схлопывает
   * дубли только ВНУТРИ одного проекта. Маршруты Caddy терминальны и матчатся
   * по порядку, поэтому два маршрута на один хост — это не «оба работают», а
   * «выигрывает первый, второй сайт молча остаётся без адреса», и увидеть это
   * изнутри панели нечем.
   *
   * Пара берётся при смене домена платформы: выводимый адрес проекта
   * приземляется на имя, которое кто-то уже привязал руками. Первая линия —
   * `platformDomainConflicts` в services/address-registry.ts (отказ ДО записи
   * настройки); здесь — защита в глубину, для строк, которые появились раньше
   * правила, и для любого будущего пути записи, который забудет спросить.
   *
   * Приоритет — выводимому адресу: он гарантия платформы, а привязанный домен
   * виден в панели и отвязывается одной кнопкой. Порядок эмиссии при этом не
   * меняется, поэтому конфиг без конфликтов рендерится байт-в-байт как раньше
   * (frozen-проверки legacy-compat).
   */
  const platformOwners = new Map<string, string>();
  for (const p of rows) {
    const addr = platformAddress(db, p.name, serverId);
    if (addr) platformOwners.set(addr.toLowerCase(), p.id);
  }
  const claimedHosts = new Set<string>();
  const claimHost = (domain: string, projectId: string): boolean => {
    const host = domain.toLowerCase();
    const platformOwner = platformOwners.get(host);
    if (platformOwner && platformOwner !== projectId) {
      console.warn(
        `caddy-config: ${host} пропущен — это платформенный адрес другого проекта ` +
          `(${platformOwner}). Отвяжите домен или переименуйте проект.`,
      );
      return false;
    }
    if (claimedHosts.has(host)) {
      console.warn(`caddy-config: ${host} пропущен — этот адрес уже занят другим маршрутом.`);
      return false;
    }
    claimedHosts.add(host);
    return true;
  };

  // One route per address a service answers on. The platform address is
  // derived rather than stored, so filtering on projects.domain would have
  // dropped every project that has no custom domain — which is most of them.
  const sites: CaddySite[] = rows.flatMap((p) => {
    const svcs = servicesByProject.get(p.id) ?? [];
    if (svcs.length === 0) return []; // not yet backfilled / no service rows

    const primary = pickPrimaryService(svcs);
    const seen = new Set<string>();
    const out: CaddySite[] = [];

    // CMS-F3: у проекта выдан CMS-клиент (ключ ставит grant-access, снимает
    // revoke) И портал маршрутизируется → редактору можно показывать сайт в
    // iframe. Ставится на ВСЕ адреса проекта (платформенный + кастомные) —
    // смена основного домена клиента не должна требовать редеплоя.
    const frameAncestors = portalOrigin && p.portalApiKeyHash ? [portalOrigin] : null;

    const serve = (s: ServiceRow, domain: string, extra: unknown[] | null): CaddySite => {
      const assets = assetsFor(p.baseDir, s);
      return {
        domain,
        kind: s.runtime === 'static' ? 'static' : 'node',
        port: s.port,
        staticRoot: staticRootFor(p.baseDir, s),
        extraRoutes: extra,
        // Spread, not `assets: assets ?? undefined` — the key must be ABSENT on
        // a site that declares none, so its rendered config (and the frozen
        // legacy-compat assertions on this exact object) stay unchanged.
        ...(assets ? { assets } : {}),
        // Та же конвенция ABSENT-ключа: сайт без CMS рендерится байт-в-байт.
        ...(frameAncestors ? { frameAncestors } : {}),
      };
    };

    /**
     * Закрывать ли выводимые адреса этого проекта от поисковых систем.
     *
     * Правило одно и оно про ДУБЛИКАТ: технический адрес закрывается только
     * тогда, когда у сайта есть настоящий дом — привязанный владельцем домен,
     * который РЕАЛЬНО отдаёт сайт (строка-редирект домом не считается: она
     * никуда не ведёт, кроме как обратно). Пока такого домена нет,
     * платформенный адрес и ЕСТЬ адрес сайта, и закрыть его значило бы
     * выкинуть сайт из поиска целиком.
     *
     * Свойство, ради которого правило именно такое: оно самоприменяется.
     * Владелец привязывает домен — следующий же `applyServerCaddyConfig`
     * (привязка домена его и зовёт) закрывает техническое имя. Отвязывает —
     * открывает обратно. Ни кнопки, ни колонки, ни миграции.
     *
     * Боевой повод — creative-solution.ru, 21.09.2026: платформенный домен
     * там одновременно адрес одного из сайтов установки, поэтому Яндекс
     * увидел `les-mubles.creative-solution.ru` как поддомен этого сайта и
     * предложил «закрыть от индексирования».
     */
    const technicalOnly = customDomainRows(db, p).some((row) => !row.redirectTo);

    // The primary's platform address always serves. It is the address the
    // project is guaranteed to answer on, so it is never allowed to become a
    // redirect.
    if (isRoutableService(primary)) {
      const platform = platformAddress(db, p.name, serverId);
      const extra = parseExtraRoutes(p.caddyExtra);
      if (platform && claimHost(platform, p.id)) {
        seen.add(platform);
        out.push({
          ...serve(primary, platform, extra),
          ...(technicalOnly ? { noindex: true } : {}),
        });
      }
      for (const row of customDomainRows(db, p)) {
        if (seen.has(row.domain)) continue;
        if (!claimHost(row.domain, p.id)) continue;
        seen.add(row.domain);
        const site = serve(primary, row.domain, extra);
        out.push(
          row.redirectTo
            ? { ...site, redirectTo: row.redirectTo, redirectStatus: row.redirectStatus }
            : site,
        );
      }
    }

    // Каждое имя, на которое отвечает сервис (`serviceRouteHosts` — одно
    // правило на весь продукт): для не-primary web/static это выводимый
    // `<сервис>.<проект>.<домен платформы>` (ROADMAP §9.3) плюс собственный
    // `services.domain`; для primary — только его `domain`, поверх
    // платформенного адреса и строк `domains` выше. Воркеры не
    // маршрутизируются никогда.
    for (const { service: s, hosts } of serviceRouteHosts(db, p.name, svcs, primary.id, serverId)) {
      if (!isRoutableService(s)) continue;
      for (const host of hosts) {
        if (seen.has(host)) continue;
        if (!claimHost(host, p.id)) continue;
        seen.add(host);
        const site = serve(s, host, s.id === primary.id ? parseExtraRoutes(p.caddyExtra) : null);
        // `s.domain` — привязанный владельцем адрес сервиса, остальные хосты
        // в этом списке выводимые (`<сервис>.<проект>.<домен платформы>`).
        out.push(technicalOnly && host !== s.domain ? { ...site, noindex: true } : site);
      }
    }

    return out;
  });

  const server = db.select().from(servers).where(eq(servers.id, serverId)).get();
  if (!server?.isLocal) return sites;

  /**
   * Системные маршруты идут ПЕРВЫМИ и вытеснить их нечем (QA F-37).
   *
   * Раньше приоритет был обратный: панель и портал добавлялись в конец и
   * только если их имя ещё не занято проектом. То есть проект, привязавший
   * `frostdeploy.<домен платформы>`, снимал панель с её собственного адреса —
   * а вместе с маршрутом исчезала и проверка клиентского сертификата, которая
   * живёт только на нём. Ровно это и произошло на живом сервере.
   *
   * Занять эти имена больше нельзя (services/address-registry.ts проверяет их
   * до записи в базу), так что здесь это защита в глубину — для строк, которые
   * успели появиться раньше правила, и для любого будущего пути записи, который
   * забудет спросить реестр. Маршруты `terminal: true` и матчатся по порядку,
   * поэтому «первым» здесь буквально означает «выигрывает».
   */
  const system: CaddySite[] = [];
  const panel = panelDomainSite(db);
  if (panel) system.push(panel);
  const portal = portalDomainSite(db);
  if (portal && portal.domain !== panel?.domain) system.push(portal);

  const claimed = new Set(system.map((s) => s.domain));
  return [...system, ...sites.filter((s) => !claimed.has(s.domain))];
}

/**
 * Re-render and apply the FULL Caddy config for one server from the DB.
 * Idempotent: config = f(DB state).
 *
 * This must be called after EVERY change to the set of addresses a server
 * serves — deploy, attach domain, detach domain, redirect change, project
 * deletion. Skipping it on any one of them leaves Caddy holding a route the DB
 * no longer describes, which is invisible from inside the panel: the stale
 * route keeps answering until some unrelated action happens to re-apply.
 */
export async function applyServerCaddyConfig(
  db: DbClient,
  serverId: string,
  resolvePrivateKey: PrivateKeyResolver,
): Promise<void> {
  const server = db.select().from(servers).where(eq(servers.id, serverId)).get();
  if (!server) throw new Error(`Server ${serverId} not found`);

  // A guest server's web server belongs to whoever else runs it. We never
  // provisioned its Caddy and must not replace its config — the guarded
  // executor would refuse anyway, but failing a deletion or a deploy over it
  // would be a confusing way to learn that.
  // Guest mode retired 2026-08-13 — branch kept for existing rows; do not extend.
  if (server.profile === 'guest') return;

  const executor = await getExecutor(server, resolvePrivateKey);
  const sites = collectServerSites(db, serverId);
  await applyCaddyConfig(executor, renderCaddyConfig(sites));
  if (server.isLocal && sites.some((site) => site.proxyAuthToken)) {
    try {
      await markProxyAuthReady();
    } catch (err) {
      // Caddy already has the authenticated hop. Keep this process protected;
      // persistence will be retried on the next apply/startup.
      console.error(
        '[proxy-auth] Caddy is protected, but the ready marker could not be saved:',
        err,
      );
    }
  }
}
