import { assetRules, isApexDomain, DEFAULT_REDIRECT_STATUS, type ResolvedAssets } from '@fd/shared';
import type { Executor } from '../lib/executor/index.js';

/**
 * Caddy as pure function of the DB: the FULL config for a server is rendered
 * from its projects and applied via `POST /load` on the target's admin API.
 *
 * This replaces v1's split brain where addRoute (admin API) and reloadCaddy
 * (Caddyfile) silently destroyed each other's state. There is no Caddyfile
 * anymore; caddy runs with `--resume` so the last loaded config survives
 * caddy restarts.
 */

export interface CaddySite {
  domain: string;
  kind: 'static' | 'node';
  port: number | null;
  /** current/<outputDir> absolute path — root for static sites */
  staticRoot: string | null;
  /** Raw Caddy JSON routes injected before the main route (redirects etc.) */
  extraRoutes: unknown[] | null;
  /**
   * Static files this (kind: 'node') site serves off disk instead of proxying,
   * with `root` already absolute — see `assetsFor` in caddy-service.ts.
   *
   * Deliberately OPTIONAL rather than `| null`: a site without one omits the key
   * entirely, so every static site and every node site that declares nothing
   * renders the exact JSON it rendered before this field existed.
   */
  assets?: ResolvedAssets & { root: string };
  /** When set, this host redirects here instead of serving the site. */
  redirectTo?: string | null;
  /**
   * Status for the redirect above: 308/301 permanent, 307/302 temporary.
   * Missing means DEFAULT_REDIRECT_STATUS — temporary (QA F-43).
   */
  redirectStatus?: number | null;
  /**
   * Require a valid client certificate for this host (mTLS).
   *
   * Set for the panel's own domain when the operator has enrolled a certificate
   * via `scripts/fd-mtls`. The TLS handshake fails without one, so the login
   * form is never served to the internet — see docs/SECURITY-HARDENING-PLAN.md.
   * Never set for customer-facing sites or the CMS portal, which must be
   * reachable from arbitrary devices.
   */
  requireClientCert?: boolean;
  /**
   * Origins, которым разрешено показывать этот сайт в iframe (CMS-F3).
   *
   * Ставится ТОЛЬКО для сайтов проекта с выданным CMS-клиентом
   * (`projects.portal_api_key_hash`) и содержит origin портала
   * (`https://cms.<платформенный-домен>`): редактор портала показывает живой
   * сайт в iframe, а blanket `X-Frame-Options: DENY` из SECURITY_HEADERS его
   * молча убивал («refused to connect»). XFO не умеет allowlist, поэтому для
   * таких сайтов DENY заменяется на `Content-Security-Policy: frame-ancestors
   * 'self' <origins>` — и XFO при этом ОБЯЗАН быть снят: браузеры дают ему
   * приоритет над frame-ancestors.
   *
   * Optional по той же конвенции, что `assets`: сайт без CMS не несёт ключа и
   * рендерится байт-в-байт как раньше (XFO DENY на месте).
   */
  frameAncestors?: string[];
  /**
   * Системный хост платформы (панель, CMS-портал) — фрейминг запрещён вообще.
   *
   * Клиентским сайтам домены Метрики разрешены всем скопом (карты кликов), но
   * админку во фрейм пускать нельзя НИКОМУ: там сессия оператора, и это
   * ровно та мишень, ради которой кликджекинг и существует. Такие хосты
   * сохраняют blanket `X-Frame-Options: DENY` и CSP не получают.
   */
  systemHost?: boolean;
  /**
   * Технический адрес платформы — закрыт от поисковых систем
   * (`X-Robots-Tag: noindex, nofollow`).
   *
   * Зачем: платформенный домен — обычный домен второго уровня, и он вполне
   * может быть адресом ОДНОГО ИЗ САЙТОВ той же установки. Тогда все
   * служебные адреса проектов (`<проект>.<домен платформы>`) выглядят для
   * поиска поддоменами этого сайта: боевой случай creative-solution.ru,
   * 21.09.2026 — Яндекс прислал «в результатах поиска найдены поддомены
   * сайта», перечислив `les-mubles.creative-solution.ru`.
   *
   * Ставится ТОЛЬКО на выводимые адреса (см. `collectServerSites`), никогда
   * на привязанный владельцем домен: домен клиента индексировать надо, это
   * весь смысл сайта.
   */
  noindex?: boolean;
  /** Secret header injected only on Caddy → panel traffic (never projects/portal). */
  proxyAuthToken?: string;
}

/**
 * Response headers applied to EVERY host.
 *
 * The apps set their own via hono's `secureHeaders()`, but that cannot cover
 * static sites: those are served straight off disk by Caddy's `file_server`, so
 * before this the deployed customer sites had no HSTS, no nosniff, no framing
 * policy at all (AUDIT H-8).
 *
 * Deliberately NOT including a CSP here: a per-site policy that is wrong is
 * worse than none, and the apps that need one already send it. HSTS is safe as a
 * blanket because Caddy only ever serves these hosts over TLS.
 */
/**
 * Origins Яндекс.Метрики, которым разрешено показывать сайт в iframe.
 *
 * Зачем: карта кликов, карта скроллинга и аналитика форм открывают ЖИВОЙ сайт
 * во фрейме внутри интерфейса Метрики. Пока на хосте стоял blanket
 * `X-Frame-Options: DENY`, все три отчёта показывали пустоту — браузер резал
 * фрейм молча, а в поддержке Метрики отвечали «добавьте адреса в CSP»
 * (боевой случай les-mubles.pro, 24.08.2026).
 *
 * Список — дословно из документации Яндекса «Установка счётчика на сайт с
 * CSP»; там же он и обновляется, поэтому копия лежит одним массивом, а не
 * размазана по коду. Региональные зеркала включены целиком: счёт может быть
 * открыт в любой из них, и отчёт framing'ом пойдёт с того домена, где сидит
 * пользователь.
 *
 * Почему это не дыра: клик-джекинг требует, чтобы атакующий управлял
 * страницей-обёрткой, а перечисленные домены — интерфейс самой Метрики.
 * Разместить там свою страницу нельзя.
 */
const METRIKA_FRAME_ANCESTORS = [
  'https://metrika.yandex.ru',
  'https://metrika.yandex.by',
  'https://metrika.yandex.com',
  'https://metrika.yandex.com.tr',
  'https://metrika.yandex.kz',
  'https://metrika.yandex.uz',
  'https://metrika.yandex',
  'https://metrika.ya.ru',
  'https://metrica.yandex.by',
  'https://metrica.yandex.com',
  'https://metrica.yandex.com.tr',
  'https://metrica.yandex.kz',
  'https://metrica.yandex',
  'https://metrica.ya.ru',
  'https://metr.yandex.ru',
  'https://metr.yandex.by',
  'https://metr.yandex.com',
  'https://metr.yandex.com.tr',
  'https://metr.yandex.kz',
  'https://analytics.yandex.by',
  'https://analytics.yandex.com',
  'https://analytics.yandex.com.tr',
  'https://analytics.yandex.kz',
];

const SECURITY_HEADERS: Record<string, string[]> = {
  'Strict-Transport-Security': ['max-age=31536000; includeSubDomains'],
  'X-Content-Type-Options': ['nosniff'],
  'X-Frame-Options': ['DENY'],
  'Referrer-Policy': ['strict-origin-when-cross-origin'],
  'Permissions-Policy': ['geolocation=(), microphone=(), camera=()'],
};

/** 25 MiB — generous for a CMS image upload, closes trivial disk-fill. */
const MAX_REQUEST_BODY_BYTES = 25 * 1024 * 1024;

/**
 * Two files, two different jobs — both managed by `scripts/fd-mtls`.
 *
 * MTLS_CA_FILE is the issuing CA, used to validate that a presented client
 * certificate chains to us at all.
 *
 * MTLS_TRUST_BUNDLE is the allowlist of currently-valid device LEAF
 * certificates. It is what makes revocation real: chain validation alone can
 * never revoke anything, because every certificate the CA ever signed keeps
 * verifying forever. Dropping a leaf from this file ends that device's access.
 *
 * Overridable for tests.
 */
const MTLS_CA_FILE = process.env.FD_MTLS_CA_FILE || '/etc/frostdeploy/mtls/ca.crt';
const MTLS_TRUST_BUNDLE =
  process.env.FD_MTLS_TRUST_BUNDLE || '/etc/frostdeploy/mtls/trusted-clients.pem';

/**
 * Caddy's admin API endpoint — a unix socket, not a TCP port.
 *
 * WHY THIS MOVED. On `localhost:2019` the admin API was reachable by ANY local
 * process, and this host runs customer code: every deployed app is a local
 * process. Demonstrated on the live host — an `fd-*` service account read the
 * whole production Caddy config over that port, which means it could equally
 * have POSTed a new one and taken over routing, TLS and file_server roots for
 * EVERY site on the machine. One compromised customer dependency was enough.
 *
 * A unix socket turns that into a filesystem permission. `|0660` sets the socket
 * mode (verified against Caddy 2.11.4 — without it Caddy creates the socket 0200
 * and even the panel cannot talk to it), and the panel's service account is put
 * in Caddy's group by harden-host.sh. Deployed apps are not, so they are simply
 * refused at connect() time.
 *
 * Group membership was chosen over a root-owned sudo helper deliberately: it is
 * strictly less privilege. Everything sensitive under /var/lib/caddy is 0600/0700
 * — TLS private keys included, checked on the live host — so the group grants
 * nothing beyond this socket.
 */
const CADDY_ADMIN_SOCKET = process.env.FD_CADDY_ADMIN_SOCKET || '/run/caddy/admin.sock';
const CADDY_ADMIN_LISTEN = `unix/${CADDY_ADMIN_SOCKET}|0660`;
/** Kept only as the fallback for hosts not yet migrated — see applyCaddyConfig. */
const CADDY_ADMIN_TCP = 'localhost:2019';

/** Redirect that preserves the requested path and query. */
function redirectRoute(from: string, to: string, status: number): Record<string, unknown> {
  return {
    match: [{ host: [from] }],
    handle: [
      {
        handler: 'static_response',
        status_code: status,
        headers: { Location: [`https://${to}{http.request.uri}`] },
      },
    ],
    terminal: true,
  };
}

/**
 * Domain → filesystem-safe slug, shared with `server/src/services/
 * traffic-service.ts`: the daily traffic job reads the exact file Caddy
 * writes here, by SSH, so both sides MUST derive the same name from the same
 * function — a second copy of this regex would drift the moment one side
 * changed and silently stop reading any traffic at all.
 */
export function sanitizeDomain(domain: string): string {
  return domain.replace(/\./g, '-');
}

// Правило «апекс или поддомен» переехало в @fd/shared: его должна знать и
// панель, чтобы показывать в мастере настройки адреса, которые получатся из
// введённого домена (QA F-08). Реэкспорт — чтобы импорты и тесты, знающие
// isApexDomain по этому модулю, не переписывались.
export { isApexDomain };

function siteRoutes(site: CaddySite, allDomains: Set<string>): unknown[] {
  const routes: unknown[] = [];

  /**
   * Canonical www route for a bare apex (SEO: one address, not two).
   *
   * Skipped when www.<apex> is attached to the project in its own right: that
   * route is terminal and rendered first, so it would otherwise swallow the
   * attached host and make an explicitly configured www domain unreachable.
   *
   * QA F-40: this used to live BELOW the redirect early-return, so an apex
   * configured as a redirect got no www route at all — `www.sfotk-ai.online`
   * was not served anywhere on the live host while the apex itself redirected
   * correctly. And when the apex redirects, www must go to the SAME target
   * directly: www → apex → target is two hops and two round trips for no gain.
   *
   * QA F-43: the implicit www → apex hop is TEMPORARY (DEFAULT_REDIRECT_STATUS),
   * not permanent. Nobody chose it — we invent it — and the owner can revoke it
   * at any moment by attaching `www` as a domain in its own right. A permanent
   * redirect nobody asked for would survive that revocation inside every browser
   * that had already seen it, and the newly attached www would be unreachable
   * for exactly the people who used it most.
   */
  if (isApexDomain(site.domain) && !allDomains.has(`www.${site.domain}`)) {
    routes.push(
      site.redirectTo
        ? redirectRoute(
            `www.${site.domain}`,
            site.redirectTo,
            site.redirectStatus ?? DEFAULT_REDIRECT_STATUS,
          )
        : redirectRoute(`www.${site.domain}`, site.domain, DEFAULT_REDIRECT_STATUS),
    );
  }

  // A redirecting domain serves nothing of its own.
  if (site.redirectTo) {
    routes.push(
      redirectRoute(site.domain, site.redirectTo, site.redirectStatus ?? DEFAULT_REDIRECT_STATUS),
    );
    return routes;
  }

  for (const extra of site.extraRoutes ?? []) {
    routes.push(extra);
  }

  // Фрейминг сайта разрешён двум и только двум сторонам: интерфейсу Метрики
  // (карты кликов/скроллинга — нужны каждому сайту платформы) и, если проекту
  // выдан CMS-клиент, редактору портала (CMS-F3).
  //
  // XFO снимается всегда, а не только у CMS-сайтов: браузеры дают
  // `X-Frame-Options` приоритет над `frame-ancestors`, поэтому оставленный
  // DENY превратил бы CSP в no-op и карты продолжили бы показывать пустоту.
  // Ослабление против прежнего DENY ровно одно — фреймить может сам сайт и
  // перечисленные домены Яндекса; произвольный чужой origin по-прежнему нет.
  const securityHeaders: Record<string, string[]> = { ...SECURITY_HEADERS };

  /**
   * Заголовком, а не `robots.txt`: файл живёт в сборке САЙТА, то есть в чужом
   * репозитории, которого мы не переписываем, и относится к хосту целиком —
   * а закрыть надо ровно один адрес из нескольких, которыми отвечает один и
   * тот же сайт. Заголовок ставится per-host, покрывает все ответы (включая
   * PDF и картинки, у которых мета-тега нет в принципе) и понимается и
   * Яндексом, и Google.
   */
  if (site.noindex) {
    securityHeaders['X-Robots-Tag'] = ['noindex, nofollow'];
  }
  if (!site.systemHost) {
    const frameAncestors = [...METRIKA_FRAME_ANCESTORS, ...(site.frameAncestors ?? [])];
    delete securityHeaders['X-Frame-Options'];
    securityHeaders['Content-Security-Policy'] = [
      `frame-ancestors 'self' ${frameAncestors.join(' ')}`,
    ];
  }

  const handlers: Record<string, unknown>[] = [
    /**
     * Headers first so they apply to whatever handler terminates below —
     * including `file_server`, which the app-layer secureHeaders() never sees.
     *
     * `deferred: true` — не косметика, а условие того, что `set` вообще
     * означает «заменить» (DOM-F1). Без него Caddy применяет операции над
     * ОТВЕТНЫМИ заголовками сразу, ещё до того как ответ существует: он
     * пишет их в пустую карту, а `reverse_proxy` потом ДОКЛАДЫВАЕТ туда
     * заголовки приложения. Получается не замена, а два значения одного
     * заголовка.
     *
     * Замер на изолированном Caddy 2.11.4 (157, 2026-09-05): апстрим отдаёт
     * `X-Frame-Options: SAMEORIGIN`, мы ставим `DENY` — наружу уходят ОБА.
     * Браузеры считают конфликтующий XFO недействительным и не применяют
     * его вовсе, то есть защита от кликджекинга у панели пропадала целиком:
     * её собственный CSP директивы `frame-ancestors` не несёт. С `deferred`
     * наружу уходит один `DENY`.
     *
     * Тем же дефектом `delete: ['Server']` не удалял Server АПСТРИМА (свой,
     * каддиевский, удалялся — он ставится рано): клиентское node-приложение
     * продолжало сообщать наружу, на чём оно написано.
     *
     * Статику это не задевало — там нет апстрима, чьи заголовки могли бы
     * доложиться, — поэтому дефект и не был виден на самых заметных сайтах.
     */
    {
      handler: 'headers',
      response: { set: securityHeaders, delete: ['Server'], deferred: true },
    },
    { handler: 'request_body', max_size: MAX_REQUEST_BODY_BYTES },
    { handler: 'encode', encodings: { gzip: {}, zstd: {} } },
  ];

  if (site.kind === 'static') {
    if (!site.staticRoot) throw new Error(`static site ${site.domain} has no staticRoot`);
    handlers.push({ handler: 'file_server', root: site.staticRoot });
  } else {
    if (!site.port) throw new Error(`node site ${site.domain} has no port`);
    handlers.push({
      handler: 'reverse_proxy',
      upstreams: [{ dial: `127.0.0.1:${site.port}` }],
      ...(site.proxyAuthToken
        ? {
            headers: {
              request: { set: { 'X-Freim-Proxy-Auth': [site.proxyAuthToken] } },
            },
          }
        : {}),
    });
  }

  /**
   * The site's subroutes, in order. One entry — the handler chain above — until
   * a node site declares `assets`, and then three (or more):
   *
   *   [0] headers + request_body + encode  — middleware, matches everything
   *   [1] the declared asset paths         — file_server off disk, terminal
   *   [.] …one more per additional rule    — §8.8, own Cache-Control each
   *   [N] reverse_proxy                    — the app
   *
   * The split is what keeps the middleware ABOVE the file_server. Appending the
   * asset route below the existing chain would have put it after
   * `reverse_proxy`, where it is dead; putting the whole chain after it would
   * have served every asset uncompressed and without HSTS/nosniff — the exact
   * headers AUDIT H-8 added — because `file_server` terminates the request and
   * the handlers below it never run.
   *
   * Rendered ONLY for kind === 'node': a static site is already served off disk
   * by the very same file_server, so this would be a no-op that changed its
   * config for nothing. Everything else keeps the single-subroute shape
   * byte-for-byte.
   */
  const subroutes: Record<string, unknown>[] = [];
  if (site.kind === 'node' && site.assets) {
    const { root } = site.assets;
    subroutes.push({ handle: handlers.slice(0, -1) });
    // Одно правило — один субмаршрут, в порядке файла (§8.8). `assetRules`
    // отдаёт и первое правило (оно лежит плоско в самом блоке), и остальные;
    // блок без `rules` даёт ровно один элемент, то есть прежний JSON.
    for (const { paths, cacheControl, fallback } of assetRules(site.assets)) {
      /**
       * Промах уходит приложению не через `pass_thru`, а через НЕСОВПАДЕНИЕ
       * маршрута: матчер `file` пускает сюда только запрос, под который на
       * диске реально есть файл (DOM-F2).
       *
       * Почему не `pass_thru`, как было. Заголовок `Cache-Control` ставится
       * обработчиком ВЫШЕ `file_server`, и он отрабатывает независимо от
       * того, нашёлся файл или нет. При `pass_thru` промах доходил до
       * приложения — и ответ приложения уезжал наружу с нашим
       * `public, max-age=31536000, immutable`. То есть ЖИВАЯ страница
       * получала год неизменяемого кэша, починить который без смены URL
       * нельзя. `fallback` по умолчанию `'proxy'`, так что это был основной
       * путь, а не край.
       *
       * Замер на изолированном Caddy 2.11.4 (стенд 157, 2026-09-05):
       * промах по `/_astro/*` → приложение отдаёт `text/html`, а наружу
       * уходит `Cache-Control: public, max-age=31536000, immutable`. С
       * матчером `file` тот же промах отдаёт страницу БЕЗ этого заголовка,
       * а попадание — с ним.
       *
       * Оставить `deferred: true` (как у заголовков безопасности) здесь
       * нельзя, и это тоже замер, а не рассуждение: тогда наш `immutable`
       * ЗАМЕНЯЕТ `no-store` приложения, то есть делает ровно то, от чего мы
       * защищаемся, только увереннее.
       *
       * `'404'` оставлен на прежней механике: там промах и обязан
       * заканчиваться здесь, а не у приложения.
       */
      const match: Record<string, unknown> = { path: paths };
      if (fallback === 'proxy') {
        match.file = { root, try_files: ['{http.request.uri.path}'] };
      }
      subroutes.push({
        match: [match],
        handle: [
          { handler: 'headers', response: { set: { 'Cache-Control': [cacheControl] } } },
          { handler: 'file_server', root },
        ],
      });
    }
    subroutes.push({ handle: handlers.slice(-1) });
  } else {
    subroutes.push({ handle: handlers });
  }

  routes.push({
    match: [{ host: [site.domain] }],
    handle: [
      {
        handler: 'subroute',
        routes: subroutes,
      },
    ],
    terminal: true,
  });

  return routes;
}

export function renderCaddyConfig(sites: CaddySite[]): Record<string, unknown> {
  const allDomains = new Set(sites.map((s) => s.domain));
  const routes = sites.flatMap((site) => siteRoutes(site, allDomains));

  const logs: Record<string, unknown> = {
    default: { writer: { output: 'stderr' }, encoder: { format: 'console' } },
  };
  const loggerNames: Record<string, string> = {};
  for (const site of sites) {
    const key = `access-${sanitizeDomain(site.domain)}`;
    logs[key] = {
      writer: {
        output: 'file',
        // Task П5 (ROADMAP §3.5): the daily traffic job reads this exact file
        // by SSH tail — see ACCESS_LOG_DIR's doc in traffic-service.ts.
        // `/var/log/caddy/` on purpose, NOT a new directory: apt's Caddy
        // package already owns it (caddy:caddy), created before this file
        // ever runs — a fresh path under /var/lib/frostdeploy would need its
        // own directory-creation step racing the very first config apply
        // (review C1/C2, task П5 fix-wave 1). Filename PREFIX changed
        // (`access-<slug>.log`, was `<slug>-access.log`) — see
        // caddy-domains.md invariant 9 for the fail2ban-glob fallout of that.
        filename: `/var/log/caddy/access-${sanitizeDomain(site.domain)}.log`,
        roll_size_mb: 10,
        roll_keep: 3,
        // `"mode"` (Caddy >= 2.9.0, verified against the file-writer's Go
        // source — `fileMode.UnmarshalJSON` requires a STRING, not a bare
        // JSON number: octal digits with or without the leading zero, e.g.
        // "0640"/"640"). Caddy's own default is 0600 root-caddy-only, which
        // the panel/executor cannot read even via the `caddy` group grant
        // below — 0640 keeps caddy:caddy ownership but makes the group
        // (which the panel's service account and every managed server's SSH
        // user already join for the admin socket, harden-host.sh §7b) able
        // to read it. NOT independently verified against a live Caddy
        // instance in this change — flagged in the task report.
        mode: '0640',
      },
      encoder: { format: 'json' },
      include: [`http.log.access.${key}`],
    };
    loggerNames[site.domain] = key;
  }

  /**
   * mTLS: per-host client-certificate policies.
   *
   * Caddy expresses this as a `tls` app connection policy matched on SNI, NOT as
   * an http handler — by the time a handler runs the handshake already succeeded,
   * which would defeat the point. `require_and_verify` makes the handshake itself
   * fail without a trusted client certificate.
   *
   * Field names here are NOT guesswork — they were verified against Caddy 2.11.4
   * on a throwaway instance. Two traps:
   *  - the ca_pool file source takes `pem_files`. The plausible-looking
   *    `trusted_ca_certs_pem_files` (what an earlier version of this file emitted)
   *    is rejected outright with `json: unknown field`, which fails the WHOLE
   *    config load — so turning mTLS on would have broken every site's routing,
   *    not just the panel's.
   *  - `ca` alone gives no revocation. The `leaf` verifier is what enforces the
   *    per-device allowlist; see MTLS_TRUST_BUNDLE above.
   */
  const mtlsHosts = sites.filter((s) => s.requireClientCert).map((s) => s.domain);
  const connectionPolicies =
    mtlsHosts.length > 0
      ? [
          {
            match: { sni: mtlsHosts },
            client_authentication: {
              ca: {
                provider: 'file',
                pem_files: [MTLS_CA_FILE],
              },
              verifiers: [
                {
                  verifier: 'leaf',
                  leaf_certs_loaders: [{ loader: 'file', files: [MTLS_TRUST_BUNDLE] }],
                },
              ],
              mode: 'require_and_verify',
            },
          },
          // Everything else keeps ordinary TLS. An empty trailing policy is how
          // Caddy expresses "default for all other SNI"; omitting it would apply
          // the mTLS policy to every host.
          {},
        ]
      : undefined;

  /**
   * HTTPS port only — listing `:80` here served every site in the clear.
   *
   * Caddy's automatic HTTP->HTTPS redirects are appended AFTER the routes we
   * render, and each site route matches on host alone and is `terminal: true`.
   * With `:80` in this list that route also answered plain HTTP and won, so the
   * redirect never ran: the panel's login form and every customer site were
   * served unencrypted. Hosts absent from the config still got a 308, which is
   * exactly what made it look like redirects were working.
   *
   * Measured on Caddy 2.11.4 with identical routes:
   *   [':80', ':443'] → GET http://host = 200 + body
   *   [':443']        → GET http://host = 308 -> https://host
   *
   * Nothing is lost by dropping it: Caddy binds the HTTP port itself for the
   * redirect server, which also answers ACME HTTP-01 challenges.
   */
  const server: Record<string, unknown> = {
    listen: [':443'],
    routes,
    logs: { logger_names: loggerNames },
  };
  if (connectionPolicies) {
    server.tls_connection_policies = connectionPolicies;
  }

  return {
    admin: { listen: CADDY_ADMIN_LISTEN },
    logging: { logs },
    apps: {
      http: {
        servers: {
          main: server,
        },
      },
    },
  };
}

/**
 * True when the rendered config enables client-certificate checking anywhere.
 *
 * Drives the forced reload below. Detected from the config rather than passed in
 * so no caller can forget it.
 */
function usesClientCerts(config: Record<string, unknown>): boolean {
  const servers = (
    config as {
      apps?: { http?: { servers?: Record<string, { tls_connection_policies?: unknown[] }> } };
    }
  ).apps?.http?.servers;
  if (!servers) return false;
  return Object.values(servers).some((s) =>
    (s.tls_connection_policies ?? []).some(
      (p) => p && typeof p === 'object' && 'client_authentication' in p,
    ),
  );
}

/** Apply a full config on the target server through its local admin API */
export async function applyCaddyConfig(
  executor: Executor,
  config: Record<string, unknown>,
): Promise<void> {
  /**
   * `Cache-Control: must-revalidate` defeats Caddy's "config is unchanged"
   * shortcut, and it is REQUIRED whenever client certificates are in play.
   *
   * The trust bundle lives in a file that Caddy reads only at config-load time,
   * and the rendered JSON just names that file — so revoking a device changes the
   * bundle while leaving the JSON byte-identical. Without this header Caddy
   * compares the JSON, logs "config is unchanged", and keeps honouring the
   * revoked certificate. Confirmed against Caddy 2.11.4: a revoked cert kept
   * working after a plain reload and stopped instantly with this header.
   *
   * Only sent when client certs are configured — every other config change is
   * fully described by the JSON, so the cheap no-op path is the right one there.
   */
  const force = usesClientCerts(config) ? `-H 'Cache-Control: must-revalidate' ` : '';
  const headers = `-H 'Content-Type: application/json' ${force}`;

  /**
   * Socket first, TCP as fallback — decided on the TARGET at run time, not here.
   *
   * The two must be able to coexist: a fleet is migrated one host at a time, and
   * this same code drives every managed server. A host whose Caddy still listens
   * on :2019 has no socket, and a migrated host has no :2019. Testing for the
   * socket on the target is the only check that is correct for both, and it makes
   * the rollout order irrelevant.
   *
   * The fallback disappears on its own: once a host has applied a config rendered
   * by this version, its admin IS the socket.
   */
  /*
   * `-s` без `-f`, а код ответа дописывается в конец через `-w` — и это
   * важнее, чем выглядит (QA E-6/F-30).
   *
   * Раньше здесь стояло `curl -sf`. `-f` заставляет curl молча вернуть 22 и
   * ВЫБРОСИТЬ тело ответа, а `-s` глушит и его собственный stderr. Между тем
   * Caddy на отказ отвечает единственным текстом, который вообще объясняет,
   * что произошло, например:
   *
   *   loading config: setting up custom log 'access-<slug>': opening log
   *   writer …: open /var/log/caddy/access-<slug>.log: permission denied
   *
   * С `-sf` и `stdout`, и `stderr` приходили ПУСТЫМИ, и владелец получал
   * «Caddy config load failed on <host>: » — двоеточие, за которым ничего.
   * Проверено живьём на стенде 30.08.2026: `curl -sf` → exit 22, обе трубы
   * пусты.
   *
   * `--fail-with-body` решил бы это одной опцией, но появился в curl 7.76;
   * на более старом хосте он даёт «option is unknown» и превращает понятный
   * отказ в непонятный. Отсюда разбор кода в шелле — он работает на любой
   * версии curl. И без башизмов (`$'\n'`, подстроки `${x%...}`): локальный
   * исполнитель зовёт `bash -c`, но удалённый уходит в login-шелл root'а на
   * ЧУЖОМ сервере, а он не обязан быть bash. Тело уезжает во временный файл,
   * код — в переменную; разбирать нечего.
   *
   * Отказ Caddy атомарен: конфиг отвергается ЦЕЛИКОМ, а работать продолжает
   * предыдущий (тоже проверено живьём — все сайты остались на 200). То есть
   * опасность не в падении, а в тишине: без текста ошибки владелец не узнает,
   * что домены и новые проекты перестали применяться.
   */
  const result = await executor.execShell(
    `body=$(mktemp); ` +
      `code=$(if [ -S ${CADDY_ADMIN_SOCKET} ]; then ` +
      `curl -s -o "$body" -w '%{http_code}' --unix-socket ${CADDY_ADMIN_SOCKET} -X POST ${headers}--data-binary @- http://localhost/load; ` +
      `else ` +
      `curl -s -o "$body" -w '%{http_code}' -X POST ${headers}--data-binary @- http://${CADDY_ADMIN_TCP}/load; ` +
      `fi); ` +
      `if [ "$code" = "200" ]; then rm -f "$body"; exit 0; fi; ` +
      `printf 'HTTP %s: ' "$code" >&2; cat "$body" >&2; rm -f "$body"; exit 1`,
    { stdin: JSON.stringify(config), allowNonZero: true, timeout: 30_000 },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Caddy config load failed on ${executor.target}: ${result.stderr || result.stdout}`,
    );
  }
}

export function parseExtraRoutes(caddyExtra: string | null): unknown[] | null {
  if (!caddyExtra?.trim()) return null;
  const parsed: unknown = JSON.parse(caddyExtra);
  if (!Array.isArray(parsed)) {
    throw new Error('caddy_extra must be a JSON array of Caddy route objects');
  }
  return parsed;
}
