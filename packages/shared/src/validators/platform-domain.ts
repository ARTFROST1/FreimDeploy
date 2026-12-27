import { z } from 'zod/v3';

/**
 * Платформенный домен и всё, что из него выводится.
 *
 * Жило в двух местах на сервере (pipeline/caddy-config.ts — isApexDomain,
 * services/caddy-service.ts — suggestAdminDomain) и было недоступно панели.
 * Из-за этого мастер настройки не мог показать владельцу, какие адреса
 * получатся из введённого домена, а когда показал бы — правило разъехалось бы с
 * серверным (QA F-08, F-17). Поэтому правило одно и лежит здесь; сервер
 * реэкспортирует его, чтобы старые импорты не менялись.
 */

const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
/** Настоящий домен обязан кончаться буквенным TLD — заодно отсекает голый IPv4. */
const HAS_ALPHA_TLD = /\.[a-z]{2,}$/i;

/**
 * Common multi-label public suffixes. Not the full PSL (that's a 10k-entry
 * dependency), just the ones our clients actually use, enough to stop the
 * naive "2 labels == apex" rule from mislabelling example.co.uk as a subdomain
 * (AUDIT T4.6).
 */
const MULTI_PART_TLDS = new Set([
  'co.uk',
  'org.uk',
  'gov.uk',
  'ac.uk',
  'co.jp',
  'co.nz',
  'co.za',
  'com.au',
  'com.br',
  'com.tr',
  'com.ua',
  'com.ru',
  'net.ru',
  'org.ru',
]);

/** Домен, на который вообще можно направить трафик: FQDN, но не голый IP. */
export function isRoutableDomain(value: string): boolean {
  const v = value.trim();
  return DOMAIN_RE.test(v) && HAS_ALPHA_TLD.test(v) && !IPV4_RE.test(v);
}

export function isIpAddress(value: string): boolean {
  return IPV4_RE.test(value.trim());
}

/**
 * True when `domain` is a registrable apex (eTLD+1) — i.e. it deserves a
 * www→apex redirect — and false for subdomains like app.example.com or a
 * www.* host itself. Handles multi-part TLDs via MULTI_PART_TLDS.
 */
export function isApexDomain(domain: string): boolean {
  const labels = domain.toLowerCase().split('.');
  if (labels.length < 2) return false;
  if (labels[0] === 'www') return false; // a www host is not an apex to redirect
  const lastTwo = labels.slice(-2).join('.');
  const suffixLabels = MULTI_PART_TLDS.has(lastTwo) ? 2 : 1;
  return labels.length === suffixLabels + 1;
}

/**
 * The FQDN we suggest for the panel's own domain, derived from the platform
 * domain. Suggesting `frostdeploy.<platform>` unconditionally produced absurd
 * third-level names when the platform domain was ALREADY a dedicated subdomain
 * (deploy.example.com → frostdeploy.deploy.example.com). So:
 *  - apex platform domain (example.com, example.co.uk) → `frostdeploy.<apex>`,
 *    leaving the apex and its wildcard free for projects;
 *  - platform domain that is already a subdomain (deploy.example.com) → itself,
 *    i.e. the panel lives there and projects get `*.deploy.example.com`.
 * Returns null when there is nothing routable to suggest (unset / bare IP).
 */
export function suggestAdminDomain(platformDomain: string | null | undefined): string | null {
  const v = (platformDomain ?? '').trim();
  if (!isRoutableDomain(v)) return null;
  return isApexDomain(v) ? `frostdeploy.${v}` : v;
}

/**
 * Поддомен-зона, которую стоит предложить ДОБАВЛЯЕМОМУ серверу.
 *
 * Схема на парк из нескольких машин, выбранная владельцем 2026-09-04: домен
 * покупается ОДИН, сервер панели остаётся на нём как есть, а каждый следующий
 * сервер получает свою зону `<имя-сервера>.<домен>` — то есть его сайты
 * оказываются уровнем глубже: `shop.s157.example.com`.
 *
 * Почему не «один wildcard на два IP», чего просит интуиция: две A-записи на
 * одном wildcard — это round-robin, а не маршрутизация. Каждое имя зоны
 * резолвится в ОБА адреса, и примерно половина запросов приходит на сервер,
 * который про этот сайт не знает. Разбор — docs/DOMAINS.md.
 *
 * Имя сервера годится в метку DNS без правки: `createServerSchema` разрешает
 * ровно `^[a-z0-9][a-z0-9-]*$`. Единственное, что здесь остаётся сделать, —
 * отсечь хвостовой дефис: схема его пропускает, а меткой DNS он быть не может.
 *
 * `null`, когда предлагать нечего: домена платформы нет или это голый IP.
 */
export function suggestServerZone(
  serverName: string,
  platformDomain: string | null | undefined,
): string | null {
  const domain = (platformDomain ?? '').trim().toLowerCase();
  if (!isRoutableDomain(domain)) return null;
  const label = serverName.trim().toLowerCase().replace(/-+$/, '');
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label)) return null;
  return `${label}.${domain}`;
}

/**
 * Куда переезжает зона сервера, когда меняется ОБЩИЙ домен платформы (PLT-F26).
 *
 * Зона сервера — это `<метка>.<домен платформы>` (см. `suggestServerZone`), то
 * есть значение ВЫВЕДЕННОЕ из общей настройки, а не выбранное человеком с нуля.
 * Значит и переезжать оно обязано вслед за ней: иначе смена домена платформы
 * уводит панель, портал и сайты главного сервера на новый домен, а сайты всех
 * добавленных серверов молча остаются на старом — парк раскалывается на два
 * домена, один из которых владелец, возможно, как раз перестал оплачивать.
 *
 * Правило ровно то же, что у адреса панели (`movePanelDomain` в
 * server/src/routes/settings.ts): переносим только ВЫВЕДЕННОЕ. Зона, лежащая
 * вне старого домена (сервер посадили на отдельный купленный домен), — это
 * осознанный выбор, и трогать его нельзя: молчаливый перенос увёл бы сайты с
 * адреса, который человек назначил руками.
 *
 * `null` — переезжать некуда или незачем: зоны нет, она не под старым доменом,
 * новый домен нероутируемый (голый IP) либо результат совпал с текущим.
 */
export function rebaseServerZone(
  currentZone: string | null | undefined,
  previousPlatformDomain: string | null | undefined,
  nextPlatformDomain: string | null | undefined,
): string | null {
  const current = (currentZone ?? '').trim().toLowerCase();
  const previous = (previousPlatformDomain ?? '').trim().toLowerCase();
  const next = (nextPlatformDomain ?? '').trim().toLowerCase();
  if (!current || !isRoutableDomain(previous) || !isRoutableDomain(next)) return null;

  const suffix = `.${previous}`;
  if (!current.endsWith(suffix)) return null;
  const label = current.slice(0, -suffix.length);
  if (!label) return null;

  const moved = `${label}.${next}`;
  return moved === current ? null : moved;
}

/** Что получится из платформенного домена. Показывается прямо под полем ввода. */
export interface PlatformAddresses {
  /** Панель FrostDeploy. */
  panel: string;
  /** CMS-портал для клиентов — всегда `cms.<домен платформы>`. */
  portal: string;
  /** Шаблон адреса сайтов проектов. */
  site: string;
  /** Апекс остаётся свободным под лендинг владельца — есть что сказать в UI. */
  apexFree: boolean;
}

/**
 * Три адреса, которые владелец получит, введя домен в мастере (QA F-08).
 * Раньше поле предлагало плейсхолдером поддомен `deploy.example.com`, и человек
 * вводил именно его — а тогда сайты уезжают на `проект.deploy.example.com`
 * вместо задуманного `проект.example.com`. Показать вывод заранее дешевле, чем
 * объяснять модель словами.
 */
export function platformAddresses(
  platformDomain: string | null | undefined,
): PlatformAddresses | null {
  const v = (platformDomain ?? '').trim().toLowerCase();
  const panel = suggestAdminDomain(v);
  if (!panel) return null;
  return {
    panel,
    portal: `cms.${v}`,
    site: `<проект>.${v}`,
    apexFree: isApexDomain(v),
  };
}

/**
 * Метки поддомена ниже регистрируемого апекса — то, что вводится в поле «Имя»
 * у регистратора. `api.example.com` → `api`, `a.b.example.co.uk` → `a.b`.
 */
function subdomainLabels(host: string): string {
  const labels = host.split('.');
  const suffixLabels = MULTI_PART_TLDS.has(labels.slice(-2).join('.')) ? 2 : 1;
  return labels.slice(0, Math.max(labels.length - suffixLabels - 1, 1)).join('.');
}

/**
 * Регистрируемый домен (eTLD+1) — тот, в чьей DNS-зоне у регистратора заводится
 * запись. `*.s157.example.co.uk` → `example.co.uk`.
 */
export function registrableDomain(host: string): string {
  const labels = host.trim().toLowerCase().replace(/^\*\./, '').split('.');
  const suffixLabels = MULTI_PART_TLDS.has(labels.slice(-2).join('.')) ? 2 : 1;
  return labels.slice(-(suffixLabels + 1)).join('.');
}

/** Одна строка, которую владелец заводит у регистратора. */
export interface DnsRecord {
  type: 'A';
  /** Значение поля «Имя/Host» у регистратора: `@` для апекса, метка для поддомена. */
  name: string;
  /**
   * В DNS какого домена эта строка заводится. Показывается рядом с «Именем»:
   * `*.s157` без ответа на вопрос «где» — это половина инструкции, и владелец
   * добавляет запись не в ту зону.
   */
  apex?: string;
  /** Полное имя, которое получится, — чтобы не гадать, как регистратор склеит. */
  host: string;
  value: string;
  /** Зачем эта строка нужна. */
  purpose: string;
  /** Строка не обязательна: без неё домен работает, но чего-то не будет. */
  optional: boolean;
}

/**
 * Точные записи, которые надо создать у регистратора, чтобы домен заработал
 * (QA F-38). До этого экран доменов показывал поле и кнопку «добавить»; какая
 * запись нужна, на какой адрес и что делать с `www`, владелец должен был
 * догадаться сам. Render и Vercel на этом шаге показывают готовую таблицу.
 *
 * Живёт в @fd/shared, чтобы панель рисовала записи прямо под полем ввода, пока
 * человек печатает, — без второго запроса к серверу и без второй копии правила
 * «апекс или поддомен».
 *
 * Для апекса записей ДВЕ: сам апекс и `www`. Про www нигде не было сказано ни
 * слова, хотя Caddy сам поднимает `www.<апекс>` → апекс (см.
 * server/src/pipeline/caddy-config.ts) — то есть маршрут есть, а DNS-записи под
 * него никто не заводит, и адрес не открывается. Она помечена `optional`:
 * без неё апекс работает, просто `www` не отвечает.
 */
export function dnsRecordsFor(domain: string, serverIp: string): DnsRecord[] {
  const host = domain.trim().toLowerCase();
  if (!host) return [];

  if (isApexDomain(host)) {
    return [
      {
        type: 'A',
        name: '@',
        host,
        value: serverIp,
        purpose: 'Сам домен — без неё не работает ничего',
        optional: false,
      },
      {
        type: 'A',
        name: 'www',
        host: `www.${host}`,
        value: serverIp,
        // QA F-44: строка описывает ровно себя — DNS-запись под адрес, который
        // сервер уже разворачивает сам. Прежний текст читался как описание
        // отдельного действия, и рядом с кнопкой «привязать www отдельным
        // доменом» получалось, что `www` показан дважды и непонятно, сделано
        // что-то уже или нет.
        purpose: `Чтобы открывался www.${host}. Разворот на ${host} сервер делает сам — больше ничего заводить не надо`,
        optional: true,
      },
    ];
  }

  return [
    {
      type: 'A',
      // Метки ниже апекса: у регистратора в поле «Имя» вводятся именно они, а не
      // полное имя — иначе получается api.example.com.example.com.
      name: subdomainLabels(host),
      host,
      value: serverIp,
      purpose: 'A-запись для этого поддомена',
      optional: false,
    },
  ];
}

/**
 * Единственная запись, которую заводят под ЗОНУ сервера.
 *
 * Зона сервера не открывается сама — на ней живут только выводимые адреса
 * проектов (`<проект>.<зона>`), поэтому нужен ровно один wildcard, а не пара
 * «апекс + www», которую отдаёт `dnsRecordsFor`. Возвращается той же формой
 * `DnsRecord`, чтобы панель рисовала её той же таблицей «Тип / Имя / Значение»,
 * что и записи домена платформы, — владельцу нечего сопоставлять глазами.
 *
 * `null`, когда рисовать нечего: зона не домен или IP сервера ещё не известен.
 */
export function wildcardRecordFor(zone: string, serverIp: string): DnsRecord | null {
  const host = zone.trim().toLowerCase();
  const ip = serverIp.trim();
  if (!isRoutableDomain(host) || !ip) return null;
  return {
    type: 'A',
    // У регистратора в поле «Имя» вводится метка со звёздочкой, а не полное
    // имя: `*.s157`, а не `*.s157.example.com` — иначе домен склеится дважды.
    name: isApexDomain(host) ? '*' : `*.${subdomainLabels(host)}`,
    apex: registrableDomain(host),
    host: `*.${host}`,
    value: ip,
    purpose: 'Адреса сайтов этого сервера',
    optional: false,
  };
}

/**
 * Домен платформы: FQDN либо IPv4 (мастер разрешает временно поставить панель на
 * голый адрес — домен добавляется позже в настройках). Проверка строгая, потому
 * что мусор в этом поле не отвергается нигде дальше: он просто уезжает в конфиг
 * Caddy, который потом не может выпустить сертификат, и связь между причиной и
 * следствием теряется.
 */
export const platformDomainSchema = z
  .string()
  .trim()
  .min(1, 'Укажите домен платформы или IP-адрес сервера')
  .refine(
    (v) => isRoutableDomain(v) || isIpAddress(v),
    'Домен должен быть похож на example.com — латиница, точки и дефисы, без протокола, пути и пробелов',
  );
