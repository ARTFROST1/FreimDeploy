import { and, eq, sql } from 'drizzle-orm';
import { isRoutableDomain, rebaseServerZone, suggestAdminDomain } from '@fd/shared';
import { projects, domains, services, servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import { getSetting } from './settings-service.js';
import { panelDomainSite, portalDomainSite } from './caddy-service.js';

/**
 * Кто занимает имя хоста на этой платформе.
 *
 * ─── Зачем (QA F-37) ────────────────────────────────────────────────────────
 *
 * До этого файла привязка своего домена проверяла ровно одно: нет ли такой
 * строки в таблице `domains`. А отвечает на этом сервере далеко не только то,
 * что в ней лежит:
 *
 *   - платформенный адрес каждого проекта — `<имя проекта>.<домен платформы>`,
 *     он ВЫВОДИТСЯ из имени и в базе не хранится (см. platformAddress);
 *   - адрес панели — `admin_domain` либо выведенный из `platform_domain`;
 *   - адрес клиентского портала — `cms.<домен платформы>`;
 *   - `services.domain` отдельного сервиса и legacy `projects.domain`.
 *
 * Ни одного из них проверка не видела. Владелец на живом сервере привязал
 * `random.<домен платформы>` к проекту — и это сработало, потому что домен
 * платформы закрыт wildcard-записью и отвечает любое имя под ним.
 *
 * Опаснее всего был случай `frostdeploy.<домен платформы>`: сборка конфигурации
 * Caddy жила по правилу «не добавлять маршрут панели, если имя уже занято
 * проектом», так что проект, привязавший адрес панели, СНИМАЛ панель с её
 * собственного адреса — вместе с проверкой клиентского сертификата, которая
 * живёт на её маршруте. Приоритет там теперь обратный (collectServerSites), а
 * этот файл — первая линия: до записи в базу.
 *
 * ─── Правило платформенного пространства имён ───────────────────────────────
 *
 * `*.<домен платформы>` — адресное пространство платформы, и привязать оттуда
 * имя как «свой домен» нельзя вообще, даже если оно сейчас свободно. Ровно как
 * `*.vercel.app` у Vercel: адрес проекта в этой зоне выдаётся по его имени и
 * меняется переименованием проекта, а не привязкой домена. Иначе «свой домен»
 * и выводимый адрес — два источника правды на одно имя, и первый же проект с
 * подходящим именем отберёт его у второго молча.
 *
 * Два исключения, оба намеренные:
 *
 *   - САМ апекс домена платформы свободен. Мастер настройки специально ставит
 *     панель на `frostdeploy.<апекс>`, чтобы апекс остался владельцу под
 *     лендинг (QA F-17), и привязать его к проекту — законный сценарий.
 *   - `www.<X>`, когда `X` уже привязан к ЭТОМУ проекту. Имя `www` проекту
 *     недоступно (RESERVED_PROJECT_NAMES), так что с выводимым адресом оно
 *     столкнуться не может, а явный `www` с редиректом на основной домен —
 *     то самое действие, которого не хватало (QA F-40).
 */
export type AddressOwnerKind =
  | 'free'
  | 'panel'
  | 'portal'
  | 'platform-address'
  | 'platform-namespace'
  | 'custom-domain'
  | 'service-domain';

export interface AddressOwner {
  kind: AddressOwnerKind;
  /** Готовое объяснение для человека. null ровно тогда, когда `kind` — 'free'. */
  reason: string | null;
  /** Проект-владелец, когда имя занято проектом. */
  projectId?: string;
  projectName?: string;
  /** Сервис-владелец, когда имя занято `services.domain`. */
  serviceName?: string;
}

const FREE: AddressOwner = { kind: 'free', reason: null };

export interface AddressOwnerOptions {
  /**
   * Проект, который хочет это имя. Влияет на формулировку («уже привязан к
   * этому проекту») и разрешает `www.<свой домен>` — см. исключения выше.
   */
  forProjectId?: string;
  /** Сервис, который переписывает СВОЙ домен: не считать это самоконфликтом. */
  excludeServiceId?: string;
}

/** Домен платформы, приведённый к нижнему регистру; '' когда не задан или это IP. */
function platformDomain(db: DbClient): string {
  const value = (getSetting(db, 'platform_domain') ?? '').trim().toLowerCase();
  return isRoutableDomain(value) ? value : '';
}

/**
 * ВСЕ пространства имён платформы: домен → серверы, которые в нём живут
 * (PLT-F22).
 *
 * Домен платформы перестал быть одним на установку — он принадлежит серверу
 * (`servers.platform_domain`), а общая настройка осталась умолчанием для тех,
 * кому своего не задали. Значит и реестр адресов обязан знать не одну зону, а
 * все: иначе имя вида `shop.freim.work` выглядело бы свободным, пока
 * `freim.work` не является ОБЩЕЙ настройкой, — и владелец смог бы привязать
 * руками домен, который платформа тут же начнёт выдавать сама.
 *
 * Отображение именно «домен → серверы», а не «домен → один сервер»: одну зону
 * могут делить несколько серверов (два сервера без своего домена делят общую
 * настройку), и разбирать, чей это адрес, нужно по ИМЕНИ проекта внутри этого
 * набора — имена проектов уникальны на сервер, а не глобально
 * (`uq_projects_server_name`).
 */
function platformZones(db: DbClient): Map<string, Set<string>> {
  const zones = new Map<string, Set<string>>();
  const add = (domain: string, serverId: string) => {
    if (!domain) return;
    const set = zones.get(domain);
    if (set) set.add(serverId);
    else zones.set(domain, new Set([serverId]));
  };

  const fallback = platformDomain(db);
  const rows = db.select({ id: servers.id, domain: servers.platformDomain }).from(servers).all();
  for (const r of rows) {
    const own = (r.domain ?? '').trim().toLowerCase();
    add(isRoutableDomain(own) ? own : fallback, r.id);
  }
  // Установка без единого сервера всё равно резервирует общую зону: там уже
  // живут адреса панели и портала.
  if (fallback && !zones.has(fallback)) zones.set(fallback, new Set());
  return zones;
}

/**
 * В какой зоне платформы лежит имя и чьи это серверы.
 *
 * Самое ДЛИННОЕ совпадение: зоны могут быть вложенными (`freim.work` и
 * `stand.freim.work`), и имя `shop.stand.freim.work` принадлежит второй, а не
 * первой. Разбирать его по короткой зоне значило бы искать проект с именем
 * `shop.stand`, которого не бывает.
 */
function serverZoneDomain(db: DbClient, serverId: string): string {
  const row = db
    .select({ domain: servers.platformDomain })
    .from(servers)
    .where(eq(servers.id, serverId))
    .get();
  const own = (row?.domain ?? '').trim().toLowerCase();
  return isRoutableDomain(own) ? own : platformDomain(db);
}

function zoneOf(db: DbClient, wanted: string): { domain: string; serverIds: Set<string> } | null {
  let best: { domain: string; serverIds: Set<string> } | null = null;
  for (const [domain, serverIds] of platformZones(db)) {
    if (!wanted.endsWith(`.${domain}`)) continue;
    if (!best || domain.length > best.domain.length) best = { domain, serverIds };
  }
  return best;
}

/** Все свои домены проекта (таблица + legacy `projects.domain`), в нижнем регистре. */
function ownDomainsOf(db: DbClient, projectId: string): Set<string> {
  const rows = db
    .select({ domain: domains.domain })
    .from(domains)
    .where(eq(domains.projectId, projectId))
    .all();
  const legacy = db
    .select({ domain: projects.domain })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  const out = new Set(rows.map((r) => r.domain.toLowerCase()));
  if (legacy?.domain) out.add(legacy.domain.toLowerCase());
  return out;
}

/**
 * Кем занято имя `name`. Формат имени НЕ проверяется — это дело схемы; здесь
 * только «кому оно уже принадлежит».
 *
 * Порядок: системные адреса (панель, портал) → выводимый адрес проекта → то,
 * что привязано руками → и только в конце запрет на пространство имён
 * платформы. Последним — чтобы имя, привязанное ДО появления этого правила
 * (на живом сервере такие есть), объяснялось как «занято проектом X», а не как
 * «нельзя в принципе»: иначе владелец не поймёт, что именно отвязывать.
 */
export function addressOwner(
  db: DbClient,
  name: string,
  opts: AddressOwnerOptions = {},
): AddressOwner {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return FREE;

  const panel = panelDomainSite(db)?.domain.toLowerCase();
  if (panel === wanted) {
    return {
      kind: 'panel',
      reason:
        `${wanted} — адрес самой панели управления. Занять его проектом нельзя: ` +
        'вместе с адресом проект снял бы и проверку клиентского сертификата, ' +
        'которая живёт на маршруте панели.',
    };
  }

  const portal = portalDomainSite(db)?.domain.toLowerCase();
  if (portal === wanted) {
    return {
      kind: 'portal',
      reason: `${wanted} — адрес клиентского CMS-портала. Это системный адрес платформы.`,
    };
  }

  const zone = zoneOf(db, wanted);
  const platform = zone?.domain ?? '';
  const underPlatform = !!zone;

  if (zone) {
    const label = wanted.slice(0, -(zone.domain.length + 1));
    // Проект ищется ТОЛЬКО среди серверов этой зоны: имена уникальны на
    // сервер, и `shop` на сервере с другим доменом к этому адресу отношения не
    // имеет (PLT-F22).
    const inZone = (serverId: string) => zone.serverIds.has(serverId);

    // Имя проекта не содержит точек (см. createProjectSchema), поэтому
    // выводимым адресом может быть только один уровень ниже платформы.
    const project = label.includes('.')
      ? undefined
      : db
          .select({ id: projects.id, name: projects.name, serverId: projects.serverId })
          .from(projects)
          .where(eq(sql`lower(${projects.name})`, label))
          .all()
          .find((p) => inZone(p.serverId));

    if (project) {
      return {
        kind: 'platform-address',
        projectId: project.id,
        projectName: project.name,
        reason:
          `${wanted} — платформенный адрес проекта «${project.name}». ` +
          'Он выдаётся по имени проекта и не привязывается вручную.',
      };
    }

    /**
     * Выводимый адрес НЕ-primary сервиса: `<сервис>.<проект>.<домен платформы>`
     * (ROADMAP §9.3, `serviceAddress` в services/caddy-service.ts). Ровно две
     * метки — ни имя проекта, ни имя сервиса точек не содержат.
     *
     * Привязать такое имя было нельзя и раньше: всё `*.<домен платформы>`
     * закрыто правилом пространства имён ниже. Но отказ звучал бы как «сюда
     * вообще нельзя», хотя настоящая причина конкретнее — имя уже занято
     * СЕРВИСОМ, и владелец, увидев общий текст, пошёл бы искать несуществующий
     * конфликт. Тот же порядок, что и у адреса проекта: сначала «кем занято»,
     * общий запрет — последним.
     */
    const dot = label.indexOf('.');
    if (dot > 0 && label.indexOf('.', dot + 1) === -1) {
      const serviceLabel = label.slice(0, dot);
      const projectLabel = label.slice(dot + 1);
      const holder = db
        .select({ id: projects.id, name: projects.name, serverId: projects.serverId })
        .from(projects)
        .where(eq(sql`lower(${projects.name})`, projectLabel))
        .all()
        .find((p) => inZone(p.serverId));
      const service = holder
        ? db
            .select({ name: services.name, runtime: services.runtime, role: services.role })
            .from(services)
            .where(
              and(
                eq(services.projectId, holder.id),
                eq(sql`lower(${services.name})`, serviceLabel),
              ),
            )
            .get()
        : undefined;
      // Воркер адреса не получает вовсе — его имя в этой зоне свободно.
      if (holder && service && (service.runtime === 'static' || service.role === 'web')) {
        return {
          kind: 'platform-address',
          projectId: holder.id,
          projectName: holder.name,
          serviceName: service.name,
          reason:
            `${wanted} — платформенный адрес сервиса «${service.name}» проекта ` +
            `«${holder.name}». Он выдаётся по именам проекта и сервиса и не ` +
            'привязывается вручную.',
        };
      }
    }
  }

  const attached = db
    .select({ projectId: domains.projectId })
    .from(domains)
    .where(eq(sql`lower(${domains.domain})`, wanted))
    .get();
  const legacy = attached
    ? undefined
    : db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(sql`lower(${projects.domain})`, wanted))
        .get();
  const holderId = attached?.projectId ?? legacy?.id;
  if (holderId) {
    const holder = db
      .select({ name: projects.name })
      .from(projects)
      .where(eq(projects.id, holderId))
      .get();
    return {
      kind: 'custom-domain',
      projectId: holderId,
      projectName: holder?.name,
      reason:
        holderId === opts.forProjectId
          ? `${wanted} уже привязан к этому проекту.`
          : `${wanted} уже привязан к проекту «${holder?.name ?? holderId}».`,
    };
  }

  const service = db
    .select({ id: services.id, name: services.name, projectId: services.projectId })
    .from(services)
    .where(eq(sql`lower(${services.domain})`, wanted))
    .all()
    .find((row) => row.id !== opts.excludeServiceId);
  if (service) {
    const holder = db
      .select({ name: projects.name })
      .from(projects)
      .where(eq(projects.id, service.projectId))
      .get();
    return {
      kind: 'service-domain',
      projectId: service.projectId,
      projectName: holder?.name,
      serviceName: service.name,
      reason: `${wanted} уже занят сервисом «${service.name}» проекта «${holder?.name ?? service.projectId}».`,
    };
  }

  // Имя ещё никем не занято — но если оно лежит в пространстве имён платформы,
  // привязать его нельзя и свободным его называть нечестно. Проверяется
  // последним: имя, привязанное ДО этого правила (на живом сервере такие есть),
  // должно объясняться как «занято проектом X», а не как «нельзя в принципе».
  if (underPlatform) {
    const wwwOfOwnDomain =
      wanted.startsWith('www.') &&
      !!opts.forProjectId &&
      ownDomainsOf(db, opts.forProjectId).has(wanted.slice(4));

    if (!wwwOfOwnDomain) {
      return {
        kind: 'platform-namespace',
        reason:
          `${wanted} — адресное пространство платформы (*.${platform}), а не свой домен. ` +
          'Адрес проекта здесь выдаётся по его имени и меняется переименованием ' +
          'проекта; привязать сюда имя вручную нельзя — так же, как у Vercel ' +
          'нельзя привязать себе имя под *.vercel.app.',
      };
    }
  }

  return FREE;
}

/**
 * Имя, которое ПОЯВИТСЯ, если назвать проект `projectName`, — и кем оно уже
 * занято. Обратная сторона того же реестра: переименования у проекта нет
 * (updateProjectSchema не принимает `name`), но при СОЗДАНИИ имя выбирается
 * свободно, и `<имя>.<домен платформы>` вполне может оказаться чужим доменом,
 * привязанным раньше. Тогда конфиг Caddy получил бы две записи на один хост.
 */
export function platformAddressConflict(
  db: DbClient,
  projectName: string,
  serverId: string,
): AddressOwner | null {
  // Зона ТОГО сервера, на котором проект создаётся (PLT-F22): имя `shop`
  // свободно на 157, даже если на 148 такой проект уже есть, — их адреса
  // теперь в разных доменах и не сталкиваются.
  const platform = serverZoneDomain(db, serverId);
  if (!platform) return null;
  const derived = `${projectName.trim().toLowerCase()}.${platform}`;

  const owner = addressOwner(db, derived);
  // 'platform-namespace' здесь ожидаем и безвреден: имя ещё свободно, проект
  // как раз и займёт его — своим выводимым адресом, а не привязкой.
  if (owner.kind === 'free' || owner.kind === 'platform-namespace') return null;
  return owner;
}

/**
 * Кто в НОВОЙ зоне уже держит имена, которые станут платформенными адресами
 * проектов, — скан перед сменой домена платформы.
 *
 * ─── Зачем ──────────────────────────────────────────────────────────────────
 *
 * `platformAddressConflict` выше проверяет одно имя в момент создания проекта.
 * Смена домена платформы переселяет ВСЕ выводимые адреса разом, и ни один из
 * них никто не проверяет: настройка просто записывается. А дедупликация в
 * `collectServerSites` живёт ВНУТРИ проекта (`seen`), так что совпадение
 * «выводимый адрес проекта A» и «привязанный домен проекта B» давало в конфиге
 * Caddy два маршрута на один хост. Маршруты терминальны и матчатся по порядку —
 * выигрывал первый, второй сайт молча оставался без адреса, и увидеть это
 * изнутри панели было нечем.
 *
 * ─── Чего скан НЕ считает конфликтом ────────────────────────────────────────
 *
 *   - апекс нового домена, привязанный к лендингу владельца: он не лежит в
 *     `*.<домен платформы>` и остаётся обычным своим доменом (см. исключения в
 *     шапке файла);
 *   - имя, которым проект уже владеет сам: после переезда оно станет и
 *     выводимым адресом, и строкой в `domains` — дубль схлопнет `seen`;
 *   - свободные имена в новой зоне ('platform-namespace') — это и есть штатный
 *     переезд.
 *
 * Системные имена будущей зоны считаются отдельно от `addressOwner`: тот
 * отвечает про ТЕКУЩИЕ настройки, а нас интересуют `cms.<новый>` и
 * `suggestAdminDomain(<новый>)`. Имя `frostdeploy` не входит в
 * RESERVED_PROJECT_NAMES (там `cms`/`admin`/`panel`/`www`) — при создании его
 * ловит `platformAddressConflict` через текущий адрес панели, но проект с таким
 * именем мог законно появиться, пока панель стояла в другом месте.
 */
export interface PlatformDomainConflict {
  /** Имя, которое станет платформенным адресом проекта в новой зоне. */
  address: string;
  projectId: string;
  projectName: string;
  /** Кто это имя уже держит. */
  owner: AddressOwner;
}

/**
 * Куда переедет зона КАЖДОГО сервера, если общая настройка станет `next`
 * (PLT-F26). Возвращаются только те, у кого зона реально меняется.
 *
 * Два разных случая, и путать их нельзя:
 *
 *  - сервер без своего домена живёт на общей настройке — его зона просто
 *    становится `next`;
 *  - сервер со своей зоной под СТАРЫМ доменом (`s157.old.ru`) переезжает
 *    вслед за ним на `s157.new.ru` — правило `rebaseServerZone` в @fd/shared;
 *  - сервер на постороннем домене (его посадили на отдельный купленный) не
 *    двигается вообще.
 */
export interface ServerZoneMove {
  serverId: string;
  serverName: string;
  from: string;
  to: string;
  /**
   * Зона была задана у сервера ЯВНО (`servers.platform_domain`), а не взята из
   * общей настройки. Только такую строку и надо переписывать: сервер на
   * умолчании и так поедет за настройкой, а запись превратила бы производное
   * значение в зафиксированное.
   */
  explicit: boolean;
}

export function serverZoneMoves(db: DbClient, newPlatformDomain: string): ServerZoneMove[] {
  const next = newPlatformDomain.trim().toLowerCase();
  if (!isRoutableDomain(next)) return [];
  const fallback = platformDomain(db);

  const rows = db
    .select({ id: servers.id, name: servers.name, domain: servers.platformDomain })
    .from(servers)
    .all();

  const out: ServerZoneMove[] = [];
  for (const r of rows) {
    const own = (r.domain ?? '').trim().toLowerCase();
    if (isRoutableDomain(own)) {
      const moved = rebaseServerZone(own, fallback, next);
      if (moved) {
        out.push({ serverId: r.id, serverName: r.name, from: own, to: moved, explicit: true });
      }
    } else if (fallback && fallback !== next) {
      out.push({ serverId: r.id, serverName: r.name, from: fallback, to: next, explicit: false });
    }
  }
  return out;
}

export function platformDomainConflicts(
  db: DbClient,
  newPlatformDomain: string,
): PlatformDomainConflict[] {
  const next = newPlatformDomain.trim().toLowerCase();
  if (!isRoutableDomain(next)) return []; // голый IP/мусор — выводить нечего
  if (next === platformDomain(db)) return []; // домен не меняется

  const futurePanel = suggestAdminDomain(next);
  const futurePortal = `cms.${next}`;

  /**
   * Проверяются ТОЛЬКО проекты, чей адрес реально переезжает, и каждый — в
   * СВОЮ будущую зону (PLT-F26).
   *
   * Раньше здесь был `select().from(projects).all()` и адрес считался как
   * `<имя>.<новый общий домен>` для всех подряд. С появлением зон на сервер
   * (PLT-F22) это стало враньём в обе стороны: проект на сервере со своей
   * зоной никуда не едет, а его выдуманный адрес в новой зоне мог совпасть с
   * чужим — и панель отказывала в смене домена, ссылаясь на конфликт,
   * которого при этой смене не возникает.
   */
  const moves = serverZoneMoves(db, next);
  const rows = moves.flatMap((move) =>
    db
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(eq(projects.serverId, move.serverId))
      .all()
      .map((p) => ({ ...p, zone: move.to })),
  );

  const out: PlatformDomainConflict[] = [];
  for (const p of rows) {
    const address = `${p.name.trim().toLowerCase()}.${p.zone}`;

    let owner: AddressOwner;
    if (address === futurePanel) {
      owner = {
        kind: 'panel',
        reason:
          `${address} станет адресом самой панели управления. Проект «${p.name}» ` +
          'останется без платформенного адреса: системные маршруты рендерятся ' +
          'первыми и вытеснить их нечем.',
      };
    } else if (address === futurePortal) {
      owner = {
        kind: 'portal',
        reason:
          `${address} станет адресом клиентского CMS-портала. Проект «${p.name}» ` +
          'останется без платформенного адреса.',
      };
    } else {
      owner = addressOwner(db, address);
    }

    if (owner.kind === 'free' || owner.kind === 'platform-namespace') continue;
    if (owner.projectId === p.id) continue; // имя, которым проект владеет сам

    out.push({ address, projectId: p.id, projectName: p.name, owner });
  }
  return out;
}

/**
 * То же самое, но для домена ОДНОГО сервера (PLT-F22).
 *
 * Смена домена сервера переселяет платформенные адреса всех ЕГО проектов
 * разом — ровно как смена общей настройки переселяет адреса всей установки. И
 * так же любой из новых адресов может приземлиться на имя, которое в новой
 * зоне уже кем-то занято: чужим доменом, привязанным руками, или адресом
 * панели/портала. Дедупликация в `collectServerSites` спасает только внутри
 * одного проекта, поэтому такой дубль уехал бы в конфиг Caddy двумя
 * маршрутами на один хост, и выиграл бы отрендерившийся первым.
 *
 * Проверяются ТОЛЬКО проекты этого сервера: чужие остаются в своих зонах и
 * никуда не переезжают.
 *
 * `null` (или пустая строка) означает ОЧИСТКУ своей зоны — сервер возвращается
 * в общую. Это тоже переезд, и разрушительнее назначения: адреса всех проектов
 * сервера уходят в зону, wildcard которой, как правило, указывает на ДРУГУЮ
 * машину. Поэтому цель считается здесь, а не у вызывающего: очистка сверяется
 * с ОБЩЕЙ настройкой ровно тем же сканом (PLT-F29).
 */
export function serverPlatformDomainConflicts(
  db: DbClient,
  serverId: string,
  newPlatformDomain: string | null,
): PlatformDomainConflict[] {
  const explicit = (newPlatformDomain ?? '').trim().toLowerCase();
  const next = explicit || platformDomain(db);
  if (!isRoutableDomain(next)) return [];
  if (next === serverZoneDomain(db, serverId)) return []; // зона не меняется

  const futurePanel = suggestAdminDomain(next);
  const futurePortal = `cms.${next}`;

  const rows = db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(eq(projects.serverId, serverId))
    .all();

  const out: PlatformDomainConflict[] = [];
  for (const p of rows) {
    const address = `${p.name.trim().toLowerCase()}.${next}`;

    let owner: AddressOwner;
    if (address === futurePanel) {
      owner = {
        kind: 'panel',
        reason:
          `${address} — это адрес самой панели управления. Проект «${p.name}» ` +
          'останется без платформенного адреса.',
      };
    } else if (address === futurePortal) {
      owner = {
        kind: 'portal',
        reason:
          `${address} — это адрес клиентского CMS-портала. Проект «${p.name}» ` +
          'останется без платформенного адреса.',
      };
    } else {
      owner = addressOwner(db, address);
    }

    if (owner.kind === 'free' || owner.kind === 'platform-namespace') continue;
    if (owner.projectId === p.id) continue; // имя, которым проект владеет сам

    out.push({ address, projectId: p.id, projectName: p.name, owner });
  }
  return out;
}
