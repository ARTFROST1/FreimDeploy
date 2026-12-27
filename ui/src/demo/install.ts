/**
 * Витринный (demo) режим панели — установка.
 *
 * Подменяет `window.fetch` и `window.EventSource` ДО рендера приложения
 * (вызывается из `main.tsx` за динамическим импортом, только когда
 * `import.meta.env.VITE_DEMO === '1'`). Ни одна страница/компонент/api-файл
 * не знает о существовании этого модуля — они просто получают правдоподобные
 * ответы в том же конверте `ApiResult`, что отдаёт настоящий сервер.
 *
 * Механика:
 *  - `fetch` разбирается по URL+методу через маленький роутер ниже и отвечает
 *    из фикстур (`./fixtures.ts`), синхронно для GET и с ~400мс задержкой для
 *    мутаций (create/update/delete/deploy) — чтобы кнопки и тосты выглядели
 *    по-настоящему.
 *  - Консоль деплоя стримит через `EventSource` (`GET /api/projects/:id/deploy/stream`),
 *    поэтому здесь же — миниатюрный движок «живого» лога: он планирует
 *    события (`step`/`log`/`status`/`complete`/`error`) через `setTimeout` и
 *    рассылает их подписанным `EventSource`-инстансам, попутно обновляя
 *    фикстуры деплоя/проекта/сервисов, когда поток завершается.
 *  - Неизвестный урл → `console.warn` + `{success:true, data:null}` вместо
 *    падения — чтобы дыры в покрытии было видно в консоли, а не в виде
 *    красного экрана.
 *  - Фавиконки: `SiteFavicon` (ui/src/lib/site-favicon.ts) грузит их
 *    напрямую через `<img src="https://<domain>/favicon.ico">`, минуя
 *    `fetch` — браузер сам делает сетевой запрос к несуществующему хосту.
 *    Перехватываем на уровне DOM, не сети: подменяем сеттер
 *    `HTMLImageElement.prototype.src` и для наших витринных доменов
 *    подставляем встроенный `data:image/svg+xml` ДО того, как браузер
 *    успел уйти в сеть — тот же видимый эффект («картинка есть»), без
 *    Service Worker и без изменений в продовом `site-favicon.ts`.
 */
import { BRAND_NAME } from '@fd/shared';

import type {
  ApiResult,
  Deployment,
  DeployStep,
  Project,
  Service,
  StepStatus,
  EnvVariable,
  DetectResult,
  DetectedService,
  ServerScan,
  Server,
  ManagedDatabase,
  PanelUser,
} from '@fd/shared';
import type { CustomDomain, ProjectAddresses, DomainReadiness } from '@/api/projects';
/**
 * §3.51: витрина типизируется КОНТРАКТОМ, который читает сама панель.
 *
 * Импорты — `import type`, поэтому в бандл не попадает ни байта (и цикла
 * `install.ts` → `api/client.ts` → `install.ts` не возникает): нужны только
 * сигнатуры, чтобы вывести форму ответа роута через `Res<typeof …>`. Брать
 * функцию api, а не имя типа, — намеренно: у половины роутов формы ответа
 * объявлены инлайн внутри `api/*.ts` и отдельного имени не имеют, а «что
 * читает панель» и есть определение того, что витрина обязана отдать.
 */
import type * as AuthApi from '@/api/auth';
import type * as BackupsApi from '@/api/backups';
import type * as CmsApi from '@/api/cms';
import type * as DeploysApi from '@/api/deploys';
import type * as GithubAppApi from '@/api/github-app';
import type * as ProjectsApi from '@/api/projects';
import type * as ServersApi from '@/api/servers';
import type * as ServicesApi from '@/api/services';
import type * as SettingsApi from '@/api/settings';
import type * as SystemApi from '@/api/system';
import type * as UsersApi from '@/api/users';
import * as db from './fixtures';

/** Форма ответа, которую панель ждёт от роута: `Res<typeof fetchProjects>`. */
type Res<F extends (...args: never[]) => unknown> = Awaited<ReturnType<F>>;

/* ─────────────────────────── envelope helpers ──────────────────────── */

function json<T>(body: ApiResult<T>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Маркер «тип ответа обязан быть назван явно» (ROADMAP §3.51).
 *
 * Витрина подменяет `fetch` и отвечает страницам вместо сервера, но никакой
 * связи с контрактом API у неё не было: `ok(data)` выводил тип из самих
 * фикстур, поэтому новое поле в ответе роута молча не отдавалось, и `tsc`
 * этого не видел — ловил только тест покрытия эндпоинтов, и тот лишь по
 * факту отсутствия РОУТА, а не поля.
 *
 * `NoInfer` гасит вывод из аргумента, а дефолт-параметр подставляет этот
 * недостижимый снаружи символ, поэтому `ok(x)` без явного типа не
 * компилируется вовсе: назвать контракт — единственный способ позвать хелпер.
 */
declare const _EXPLICIT_RESPONSE_TYPE: unique symbol;
type ExplicitResponseType = typeof _EXPLICIT_RESPONSE_TYPE;

function ok<T = ExplicitResponseType>(data: NoInfer<T>, status = 200): Response {
  return json<T>({ success: true, data }, status);
}

function fail(code: string, message: string, status = 400): Response {
  return json({ success: false, error: { code, message } }, status);
}

/**
 * ЧЕСТНЫЙ ОТКАЗ — правило витрины: **демо никогда не принимает чужой секрет
 * или адрес так, будто это сработало.**
 *
 * Симулировать деплой с живым логом можно: посетитель ничего не вводил, а
 * плашка внизу экрана всё время говорит, что данные вымышленные. Но если он
 * набрал адрес СВОЕГО сервера, свой GitHub-токен, ключи от своего S3 или
 * новый пароль — ответить «готово» значит соврать в единственном месте, где
 * это дорого: он решит, что подключил боевую инфраструктуру.
 *
 * Кнопки и формы при этом на месте и открываются: они и есть то, что
 * продаётся. Отказ приходит на сабмите — сообщение уходит прямо в тост
 * страницы (`onError: toast.error(err.message)` в её мутации).
 */
function showcase(what: string): Response {
  return json(
    {
      success: false,
      error: {
        code: 'DEMO_SHOWCASE',
        message: `Это витрина: ${what} здесь не происходит — сервера за демо нет. На своём сервере этот шаг делает панель, поставьте её и попробуйте по-настоящему.`,
      },
    },
    400,
  );
}

function unknown(method: string, path: string): Response {
  console.warn(`[demo] неизвестный эндпоинт: ${method} ${path} — отдаю пустышку`);
  return ok<null>(null);
}

/** Мутации отвечают не мгновенно — иначе кнопки/тосты выглядят подозрительно. */
function mutationDelay(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 350 + Math.random() * 150));
}

async function readBody<T = Record<string, unknown>>(init?: RequestInit): Promise<T> {
  if (!init?.body) return {} as T;
  try {
    return JSON.parse(String(init.body)) as T;
  } catch {
    return {} as T;
  }
}

/* ───────────────────────────── mini router ─────────────────────────── */

/**
 * `Record<string, string>` triggers `noUncheckedIndexedAccess` on every
 * destructured field (`{ id }` becomes `string | undefined`) even though
 * `matchRoute` below always fills in exactly the keys the path declares —
 * there is no realistic TS shape for "an object with exactly the keys named
 * in this arbitrary route-string's `:params`" without per-route generics,
 * which would multiply every one of the ~90 routes below. `any` here is
 * confined to this one router-plumbing boundary; every value it hands back
 * out (`ok<T>(...)`) is still fully typed against `@fd/shared`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RouteParams = any;

type Handler = (params: RouteParams, url: URL, init?: RequestInit) => Promise<Response> | Response;

interface Route {
  method: string;
  regex: RegExp;
  keys: string[];
  handler: Handler;
}

const routes: Route[] = [];

/** `path` uses `:param` segments, e.g. `/api/projects/:id/services/:serviceId`. */
function on(method: string, path: string, handler: Handler): void {
  const keys: string[] = [];
  const pattern = path
    .split('/')
    .map((seg) => {
      if (seg.startsWith(':')) {
        keys.push(seg.slice(1));
        return '([^/]+)';
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  routes.push({ method, regex: new RegExp(`^${pattern}$`), keys, handler });
}

function matchRoute(
  method: string,
  pathname: string,
): { route: Route; params: Record<string, string> } | null {
  for (const route of routes) {
    if (route.method !== method) continue;
    const m = route.regex.exec(pathname);
    if (!m) continue;
    const params: Record<string, string> = {};
    route.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1] ?? '')));
    return { route, params };
  }
  return null;
}

/* ═══════════════════════════ AUTH ═══════════════════════════════════ */

on('GET', '/api/auth/challenge', () =>
  ok<Res<typeof AuthApi.getChallenge>>({
    challenge: `demo-${Math.random().toString(36).slice(2)}`,
    // Низкая сложность — это демо-режим, а не настоящая защита от перебора;
    // решение считается прямо в браузере (`ui/src/lib/pow.ts`), и на
    // реалистичной сложности (18) владелец ждал бы ощутимо на витрине.
    difficulty: 4,
    expiresAt: Date.now() + 120_000,
    sig: 'demo-signature',
  }),
);

on('POST', '/api/auth/login', () =>
  ok<Res<typeof AuthApi.login>>({ authenticated: true, user: db.currentUser }),
);
on('POST', '/api/auth/logout', () => ok<Res<typeof AuthApi.logout>>({ loggedOut: true }));
// §3.51: `user` здесь НЕ украшение — по нему панель считает права (`can()`),
// и без него витрина показывала урезанный интерфейс без «Аккаунтов»,
// платформенных секций настроек и настройки бэкапов.
on('GET', '/api/auth/check', () =>
  ok<Res<typeof AuthApi.checkAuth>>({ authenticated: true, user: db.currentUser }),
);

on('GET', '/api/auth/sessions', () =>
  ok<Res<typeof AuthApi.listSessions>>({ sessions: db.sessions }),
);
on('DELETE', '/api/auth/sessions/:id', async ({ id }) => {
  await mutationDelay();
  const idx = db.sessions.findIndex((s) => s.id === id);
  if (idx >= 0) db.sessions.splice(idx, 1);
  return ok<Res<typeof AuthApi.revokeSession>>({ revoked: true });
});

/* ═════════════════════ GITHUB APP / АККАУНТЫ / ЖУРНАЛ ════════════════ */

on('GET', '/api/github-app/status', () =>
  ok<Res<typeof GithubAppApi.fetchGithubAppStatus>>(db.githubApp),
);
on('GET', '/api/github-app/repos', () =>
  ok<Res<typeof GithubAppApi.fetchGithubAppRepos>>(db.githubAppRepos),
);
on('POST', '/api/github-app/manifest-state', async () => {
  await mutationDelay();
  return showcase('создание GitHub App в вашем аккаунте');
});

on('GET', '/api/users', () => ok<Res<typeof UsersApi.listUsers>>({ users: db.panelUsers }));
on('POST', '/api/users', async () => {
  await mutationDelay();
  return showcase('создание аккаунта с паролем');
});
on('PATCH', '/api/users/:id', async ({ id }, _u, init) => {
  await mutationDelay();
  const body = await readBody<Partial<PanelUser>>(init);
  const user = db.panelUsers.find((u) => u.id === id);
  if (user) Object.assign(user, body);
  if (!user) return fail('NOT_FOUND', 'Аккаунт не найден', 404);
  return ok<Res<typeof UsersApi.updateUser>>({ user });
});
on('DELETE', '/api/users/:id', async ({ id }) => {
  await mutationDelay();
  const idx = db.panelUsers.findIndex((u) => u.id === id);
  if (idx >= 0) db.panelUsers.splice(idx, 1);
  return ok<Res<typeof UsersApi.deleteUser>>({ deleted: true });
});

on('POST', '/api/users/:id/reset-password', async () => {
  await mutationDelay();
  return showcase('выдача нового пароля аккаунту');
});

on('GET', '/api/audit', (_p, url) => {
  const event = url.searchParams.get('event');
  const entries = event ? db.auditEntries.filter((e) => e.event === event) : db.auditEntries;
  return ok<Res<typeof UsersApi.listAudit>>({ entries, events: db.auditEvents });
});

/* ═══════════════════════════ SETTINGS ════════════════════════════════ */

on('GET', '/api/settings', () => ok<Res<typeof SettingsApi.fetchSettings>>(db.platformSettings));
on('PUT', '/api/settings', async (_p, _u, init) => {
  await mutationDelay();
  const body = await readBody<Record<string, string>>(init);
  // Токен GitHub — чужой секрет: принять его «успешно» нельзя (см. showcase).
  // Остальные настройки платформы правятся: они живут в памяти вкладки.
  if (body.github_pat) return showcase('сохранение токена GitHub');
  Object.assign(db.platformSettings, body);
  return ok<Res<typeof SettingsApi.updateSettings>>({ updated: true });
});
on('GET', '/api/settings/github-status', () =>
  ok<Res<typeof SettingsApi.fetchGithubStatus>>(db.githubStatus),
);
on('POST', '/api/settings/notify-test', async () => {
  await mutationDelay();
  return showcase('отправка тестового уведомления');
});
// QA F-8: the settings page's eye asks the server for the plaintext.
on('GET', '/api/settings/github-pat/reveal', () =>
  ok<Res<typeof SettingsApi.revealGithubPat>>({ value: 'ghp_demo0000000000000000000000000000' }),
);
on('GET', '/api/settings/setup-status', () =>
  ok<Res<typeof SettingsApi.checkSetupStatus>>({ completed: true }),
);
on('POST', '/api/settings/setup', async () => {
  await mutationDelay();
  return ok<Res<typeof AuthApi.setup>>({
    setup: true,
    panelDomain: db.PANEL_DOMAIN,
    panelUrl: `https://${db.PANEL_DOMAIN}`,
    portalDomain: db.PORTAL_DOMAIN,
    caddyApplied: true,
    caddyError: null,
    caddySkipped: null,
  });
});
on('PUT', '/api/settings/password', async () => {
  await mutationDelay();
  return showcase('смена пароля');
});

on('GET', '/api/settings/totp', () => ok<Res<typeof AuthApi.getTotpStatus>>(db.totpStatus));
on('POST', '/api/settings/totp/setup', async () => {
  await mutationDelay();
  return ok<Res<typeof AuthApi.beginTotpSetup>>({
    secret: 'JBSWY3DPEHPK3PXP',
    uri: `otpauth://totp/${encodeURIComponent(BRAND_NAME)}:admin?secret=JBSWY3DPEHPK3PXP&issuer=${encodeURIComponent(BRAND_NAME)}`,
  });
});
on('POST', '/api/settings/totp/enable', async () => {
  await mutationDelay();
  db.totpStatus.enabled = true;
  db.totpStatus.pendingSetup = false;
  return ok<Res<typeof AuthApi.enableTotp>>({
    enabled: true,
    recoveryCodes: Array.from({ length: 10 }, (_, i) => `demo-${1000 + i}-code`),
  });
});
on('POST', '/api/settings/totp/disable', async () => {
  await mutationDelay();
  db.totpStatus.enabled = false;
  return ok<Res<typeof AuthApi.disableTotp>>({ enabled: false });
});

on('GET', '/api/settings/mtls', () => ok<Res<typeof AuthApi.getMtlsStatus>>(db.mtlsStatus));
on('PUT', '/api/settings/mtls', async (_p, _u, init) => {
  await mutationDelay();
  const body = await readBody<{ enabled: boolean }>(init);
  db.mtlsStatus.enabled = body.enabled;
  db.mtlsStatus.active = body.enabled;
  return ok<Res<typeof AuthApi.setMtlsEnabled>>(db.mtlsStatus);
});
on('POST', '/api/settings/mtls/apply', async () => {
  await mutationDelay();
  return ok<Res<typeof AuthApi.applyMtls>>(db.mtlsStatus);
});

on('GET', '/api/settings/login-attempts', () =>
  ok<Res<typeof AuthApi.getLoginAttempts>>(db.loginAttempts),
);
on('GET', '/api/settings/dns-records', () =>
  ok<Res<typeof SettingsApi.fetchDnsRecords>>(db.dnsRecords),
);
on('POST', '/api/settings/dns-verify', () =>
  ok<Res<typeof SettingsApi.verifyDns>>({
    domain: db.PLATFORM_DOMAIN,
    verified: true,
    actualIp: db.LOCAL_SERVER_IP,
    serverIp: db.LOCAL_SERVER_IP,
  }),
);
on('GET', '/api/settings/admin-domain-suggestion', () =>
  ok<Res<typeof SettingsApi.fetchAdminDomainSuggestion>>(db.adminDomainSuggestion),
);
on('GET', '/api/settings/ip-whitelist', () =>
  ok<Res<typeof SettingsApi.fetchIpWhitelist>>(db.ipWhitelist),
);
on('PUT', '/api/settings/ip-whitelist', async (_p, _u, init) => {
  await mutationDelay();
  const body = await readBody<{ list: string[] }>(init);
  db.ipWhitelist.list = body.list ?? db.ipWhitelist.list;
  return ok<Res<typeof SettingsApi.saveIpWhitelist>>(db.ipWhitelist);
});

/* ═══════════════════════════ SYSTEM ══════════════════════════════════ */

on('GET', '/api/system', () => ok<Res<typeof SystemApi.fetchSystemMetrics>>(db.systemMetrics()));
on('GET', '/api/system/logs/:serviceName', ({ serviceName }) =>
  ok<Res<typeof SystemApi.fetchServiceLogs>>({
    logs: db.serviceLogs[serviceName] ?? [`Нет журнала для «${serviceName}» в демо-режиме`],
  }),
);

/**
 * Самообновление панели (спека 2026-09-07, §5.3). Кнопку на витрине можно
 * НАЖАТЬ — и увидеть весь путь: «Обновляется…», смена номера, тост «Обновлено
 * до X». Секрета посетителя тут нет (правило `showcase` не при чём): он ничего
 * не вводит, а «обновляется» вымышленная панель внутри его же вкладки.
 */
on('GET', '/api/system/update', () => {
  const demo = db.selfUpdateDemo;
  // Три опроса по 3 с — примерно те же секунды, что настоящий прогон тратит
  // на скачивание и рестарт; мгновенный переход выглядел бы подделкой.
  if (demo.phase === 'running' && ++demo.polls >= 3) {
    demo.phase = 'done';
    // `latest` может быть `null` (номер витрины не разбирается как x.y.z) —
    // тогда стартовать было нельзя, и доезжать тоже некуда.
    if (db.selfUpdate.latest) demo.current = db.selfUpdate.latest;
    if (demo.lastRun) {
      demo.lastRun = { ...demo.lastRun, result: 'success', finishedAt: db.iso(0) };
    }
  }
  return ok<Res<typeof SystemApi.fetchSelfUpdateStatus>>(db.selfUpdateStatus());
});

on('POST', '/api/system/update/check', async () => {
  await mutationDelay();
  db.selfUpdateDemo.checkedAt = db.iso(0);
  return ok<Res<typeof SystemApi.checkSelfUpdate>>(db.selfUpdateStatus());
});

on('POST', '/api/system/update', async () => {
  await mutationDelay();
  const demo = db.selfUpdateDemo;
  const blocked = db.selfUpdateStatus().blockedReason;
  // Тот же 409, что у сервера: карточка показывает его текст в тосте.
  if (blocked) return fail('UPDATE_BLOCKED', 'Обновление сейчас недоступно', 409);
  demo.phase = 'running';
  demo.polls = 0;
  demo.lastRun = {
    startedAt: db.iso(0),
    fromVersion: demo.current,
    // Сюда доходят только когда `blockedReason === null`, а это значит, что
    // `latest` разобрался; `??` — страховка типа, не ветка логики.
    toVersion: db.selfUpdate.latest ?? demo.current,
    trigger: 'manual',
    actor: db.currentUser.username,
    result: 'pending',
  };
  return ok<Res<typeof SystemApi.startSelfUpdate>>(db.selfUpdateStatus(), 202);
});

on('GET', '/api/system/update/log', () =>
  ok<Res<typeof SystemApi.fetchSelfUpdateLog>>({ lines: db.selfUpdateLog() }),
);

/* ═══════════════════════════ SERVERS ═════════════════════════════════ */

function projectCountFor(serverId: string): number {
  return db.projects.filter((p) => p.serverId === serverId).length;
}

on('GET', '/api/servers', () =>
  ok<Res<typeof ServersApi.fetchServers>>(
    db.servers.map((s) => ({ ...s, projectCount: projectCountFor(s.id) })),
  ),
);
on('GET', '/api/servers/:id', ({ id }) => {
  const server = db.servers.find((s) => s.id === id);
  if (!server) return fail('NOT_FOUND', 'Сервер не найден', 404);
  return ok<Res<typeof ServersApi.fetchServer>>({
    ...server,
    projects: db.projects.filter((p) => p.serverId === id),
    publicKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${id}demo frostdeploy@panel`,
  });
});
on('POST', '/api/servers', async () => {
  await mutationDelay();
  return showcase('подключение сервера по SSH');
});
on('POST', '/api/servers/:id/check', async ({ id }) => {
  await mutationDelay();
  const server = db.servers.find((s) => s.id === id);
  if (server && server.status === 'provisioning') {
    server.status = 'online';
    server.publicIp = server.publicIp ?? '203.0.113.99';
    server.lastSeenAt = db.iso(0);
  }
  return ok<Res<typeof ServersApi.checkServer>>({
    reachable: server?.status !== 'unreachable',
    ready: true,
    missing: [],
    facts: { os: 'Ubuntu 22.04', node: 'v22.11.0' },
    publicIp: server?.publicIp ?? null,
  });
});
on('POST', '/api/servers/:id/host-key/scan', async ({ id }) => {
  await mutationDelay();
  const server = db.servers.find((s) => s.id === id);
  if (!server) return fail('NOT_FOUND', 'Сервер не найден', 404);
  return ok<Res<typeof ServersApi.scanServerHostKey>>({
    candidates: [
      {
        algorithm: 'ssh-ed25519',
        publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDemoFrostDeployHostKey',
        fingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      },
    ],
    currentFingerprint: server.sshHostFingerprint ?? null,
  });
});
on('POST', '/api/servers/:id/host-key/confirm', async ({ id }, _u, init) => {
  await mutationDelay();
  const server = db.servers.find((s) => s.id === id);
  if (!server) return fail('NOT_FOUND', 'Сервер не найден', 404);
  const body = await readBody<{ publicKey: string; fingerprint: string }>(init);
  server.sshHostPublicKey = body.publicKey;
  server.sshHostFingerprint = body.fingerprint;
  server.sshHostKeyVerifiedAt = db.iso(0);
  return ok<Res<typeof ServersApi.confirmServerHostKey>>(server);
});
// ROADMAP §8.0: ручной перекат конфига Caddy. В витрине — честный ответ по
// числу проектов на сервере: считать маршруты по-настоящему тут не из чего.
on('POST', '/api/servers/:id/caddy-apply', async ({ id }) => {
  await mutationDelay();
  const server = db.servers.find((s) => s.id === id);
  if (!server) return fail('NOT_FOUND', 'Сервер не найден', 404);
  return ok<Res<typeof ServersApi.applyServerCaddy>>({
    applied: true,
    sites: db.projects.filter((p) => p.serverId === id).length,
  });
});
/**
 * Проверка зоны сервера (PLT-F22). В витрине показываем ОБА интересных
 * исхода: у сервера со своим доменом запись верна, у панельного зоны нет
 * вовсе. Средний случай — «отвечает чужой IP» — в фикстурах не изображаем:
 * он про настоящий DNS, а не про данные.
 */
on('GET', '/api/servers/:id/domain-check', async ({ id }) => {
  const server = db.servers.find((s) => s.id === id);
  if (!server) return fail('NOT_FOUND', 'Сервер не найден', 404);
  const zone = server.platformDomain;
  if (!zone) {
    return ok<Res<typeof ServersApi.checkServerDomain>>({
      zone: null,
      expectedIp: server.publicIp,
      actualIp: null,
      ok: false,
      reason: 'no-zone',
    });
  }
  return ok<Res<typeof ServersApi.checkServerDomain>>({
    zone,
    probe: `fd-dns-probe.${zone}`,
    expectedIp: server.publicIp,
    actualIp: server.publicIp,
    ok: true,
    reason: 'ok',
  });
});
on('POST', '/api/servers/:id/scan', async ({ id }) => {
  await mutationDelay();
  const scan = db.serverScans[id];
  if (scan) return ok<Res<typeof ServersApi.scanServer>>(scan);
  const server = db.servers.find((s) => s.id === id);
  if (server?.status === 'unreachable') {
    return ok<Res<typeof ServersApi.scanServer>>({
      reachable: false,
      error: 'SSH: Connection timed out',
    } satisfies {
      reachable: false;
      error: string;
    });
  }
  const generic: ServerScan = {
    scannedAt: db.iso(0),
    os: { pretty: 'Ubuntu 22.04.4 LTS', systemd: true },
    ports: [
      { address: '0.0.0.0', port: 80, process: 'caddy' },
      { address: '0.0.0.0', port: 443, process: 'caddy' },
    ],
    webServer: { kind: 'caddy', version: '2.8.4', owns80: true, owns443: true },
    firewall: { kind: 'ufw', active: true, summary: '22,80,443/tcp разрешены' },
    controlPanel: { kind: 'none', evidence: [] },
    tooling: {
      node: 'v22.11.0',
      npm: '10.9.0',
      pnpm: '9.15.0',
      git: '2.43.0',
      rsync: '3.2.7',
      curl: '7.81.0',
    },
    users: [],
    sudo: { nonInteractive: true },
    managedByUs: true,
    recommendation: {
      profile: 'owner',
      ownerBlocked: false,
      reasons: ['Чужих сервисов не обнаружено.'],
    },
  };
  return ok<Res<typeof ServersApi.scanServer>>(generic);
});
on('PUT', '/api/servers/:id', async ({ id }, _u, init) => {
  await mutationDelay();
  const server = db.servers.find((s) => s.id === id);
  if (!server) return fail('NOT_FOUND', 'Сервер не найден', 404);
  const body = await readBody<Partial<Server>>(init);
  Object.assign(server, body, { updatedAt: db.iso(0) });
  return ok<Res<typeof ServersApi.updateServerProfile>>(server);
});
on('DELETE', '/api/servers/:id', async ({ id }) => {
  await mutationDelay();
  const idx = db.servers.findIndex((s) => s.id === id);
  if (idx >= 0) db.servers.splice(idx, 1);
  return ok<Res<typeof ServersApi.deleteServer>>({ deleted: true });
});

/* ═══════════════════════════ CMS ═════════════════════════════════════ */

on('GET', '/api/cms/status', () => ok<Res<typeof CmsApi.getCmsStatus>>(db.cms.status));
on('POST', '/api/cms/enable', async () => {
  await mutationDelay();
  db.cms.status.enabled = true;
  db.cms.status.active = true;
  return ok<Res<typeof CmsApi.enableCms>>(db.cms.status);
});
on('POST', '/api/cms/disable', async () => {
  await mutationDelay();
  db.cms.status.enabled = false;
  db.cms.status.active = false;
  return ok<Res<typeof CmsApi.disableCms>>(db.cms.status);
});
on('GET', '/api/cms/clients', () => ok<Res<typeof CmsApi.getCmsClients>>(db.cms.clients));
on('POST', '/api/cms/clients/:id/reset-password', async () => {
  await mutationDelay();
  return ok<Res<typeof CmsApi.resetClientPassword>>({
    password: `demo-${Math.random().toString(36).slice(2, 10)}`,
  });
});
on('DELETE', '/api/cms/clients/:id', async ({ id }) => {
  await mutationDelay();
  const idx = db.cms.clients.findIndex((c) => c.id === id);
  if (idx >= 0) db.cms.clients.splice(idx, 1);
  return ok<Res<typeof CmsApi.deleteCmsClient>>({ deleted: true as const });
});
on('POST', '/api/cms/restart', async () => {
  await mutationDelay();
  return ok<Res<typeof CmsApi.restartCms>>(undefined);
});

/* ═══════════════════════════ BACKUPS ═════════════════════════════════ */

on('GET', '/api/backups/config', () =>
  ok<Res<typeof BackupsApi.fetchBackupConfig>>(db.backupConfig),
);
// PLT-F16: показ секретов восстановления. В витрине значения ВЫМЫШЛЕННЫЕ и
// заметно об этом говорят — демо крутится на публичной странице.
on('POST', '/api/backups/config/reveal', async () =>
  ok<Res<typeof BackupsApi.revealBackupSecrets>>({
    passphrase: 'demo-passphrase-not-a-real-secret',
    encryptionKey: 'demo0000000000000000000000000000000000000000000000000000000000de',
  }),
);
on('PUT', '/api/backups/config', async () => {
  await mutationDelay();
  return showcase('сохранение доступов к хранилищу S3');
});
on('POST', '/api/backups/config/test', async () => {
  await mutationDelay();
  return ok<Res<typeof BackupsApi.testBackupConnection>>({ ok: true });
});
on('GET', '/api/backups', () => ok<Res<typeof BackupsApi.fetchBackups>>(db.backupObjects));
on('POST', '/api/backups', async () => {
  await mutationDelay();
  const entry = {
    key: `platform/${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.tar.gz.age`,
    date: db.iso(0),
    size: 18_900_000,
  };
  db.backupObjects.unshift(entry);
  return ok<Res<typeof BackupsApi.createBackup>>(entry);
});
on('POST', '/api/backups/restore', async () => {
  await mutationDelay();
  return ok<Res<typeof BackupsApi.restoreBackup>>({
    restored: true,
    message: 'Восстановление из демо-снимка выполнено',
  });
});

on('GET', '/api/backups/servers/:id/status', ({ id }) => {
  const runs = db.backupRuns[id] ?? [];
  const byInstance = (instance: 'platform' | 'sites') => {
    const forInstance = runs.filter((r) => r.instance === instance);
    const lastRun = forInstance[0] ?? null;
    const lastSuccess = forInstance.find((r) => r.ok) ?? null;
    const ageSeconds = lastSuccess
      ? Math.floor(
          (Date.now() - new Date(lastSuccess.finishedAt ?? lastSuccess.startedAt).getTime()) / 1000,
        )
      : null;
    return { instance, lastRun, lastSuccess, ageSeconds };
  };
  return ok<Res<typeof BackupsApi.fetchServerBackupStatus>>({
    serverId: id,
    configured: (db.backupRuns[id]?.length ?? 0) > 0,
    instances: [byInstance('platform'), byInstance('sites')],
  });
});
on('POST', '/api/backups/servers/:id/provision', async () => {
  await mutationDelay();
  return showcase('раскатка агента бэкапов на сервер');
});
on('POST', '/api/backups/servers/:id/run', async ({ id }) => {
  await mutationDelay();
  return ok<Res<typeof BackupsApi.runServerBackup>>({
    jobId: `job-${Math.random().toString(36).slice(2, 8)}`,
    coalesced: false,
    instance: 'platform',
    queued: [{ instance: 'platform', jobId: `job-${id}`, coalesced: false }],
  });
});
on('GET', '/api/backups/runs', ({}, url) => {
  const serverId = url.searchParams.get('serverId');
  const limit = Number(url.searchParams.get('limit') ?? '50');
  const all = serverId ? (db.backupRuns[serverId] ?? []) : Object.values(db.backupRuns).flat();
  return ok<Res<typeof BackupsApi.fetchBackupRuns>>(all.slice(0, limit));
});
on('GET', '/api/backups/policy', () =>
  ok<Res<typeof BackupsApi.fetchBackupPolicy>>(db.backupPolicy),
);
on('POST', '/api/backups/servers/:id/prune', async ({ id }) => {
  await mutationDelay();
  return ok<Res<typeof BackupsApi.pruneServerBackups>>({
    results: [
      {
        instance: 'platform',
        ok: true,
        refused: false,
        keptCount: 12,
        forgottenCount: 3,
        error: null,
      },
      {
        instance: 'sites',
        ok: true,
        refused: false,
        keptCount: 8,
        forgottenCount: 2,
        error: null,
        __serverId: id,
      } as never,
    ],
  });
});
on('GET', '/api/backups/restore/status', () =>
  ok<Res<typeof BackupsApi.fetchRestoreStatus>>({ lastFailure: db.restoreFailure }),
);
on('POST', '/api/backups/restore/status/dismiss', async () => {
  await mutationDelay();
  return ok<Res<typeof BackupsApi.dismissRestoreFailure>>({ dismissed: true });
});

on('GET', '/api/backups/servers/:id/snapshots', ({ id }) =>
  ok<Res<typeof BackupsApi.fetchServerSnapshots>>(db.backupSnapshots[id] ?? []),
);
on('POST', '/api/backups/servers/:id/restore/dry-run', async () => {
  await mutationDelay();
  return ok<Res<typeof BackupsApi.restoreDryRun>>({
    files: 214,
    bytes: 8_912_000,
    created: 6,
    overwritten: 208,
    examples: ['releases/current/index.html', 'releases/current/assets/app.js', '.env'],
    // §6.17: env-файлы и симлинки — отдельные поля плана, а не строки в общем
    // списке примеров. Витрина показывает и то, и другое: обе плашки несут
    // предупреждение, которого в «файлов 214» не видно.
    envFiles: ['env/web.env'],
    envFileCount: 1,
    overwrittenIsLowerBound: false,
    symlinks: [],
    symlinkCount: 0,
  });
});

// §6.22 п.1: чек-лист бакета. В витрине — «как на здоровом боевом бакете»:
// оба пункта включены, у Object Lock видно режим и срок.
on('GET', '/api/backups/servers/:id/bucket-checks', async () => {
  await mutationDelay();
  return ok<Res<typeof BackupsApi.fetchBucketChecks>>({
    bucket: 'freimdeploy-backups',
    checks: [
      { key: 'versioning', state: 'on', detail: 'Enabled' },
      { key: 'object_lock', state: 'on', detail: 'GOVERNANCE, 25 дн.' },
    ],
  });
});
on('POST', '/api/backups/servers/:id/restore', async () => {
  await mutationDelay();
  return ok<Res<typeof BackupsApi.startRestore>>({
    jobId: `restore-${Math.random().toString(36).slice(2, 8)}`,
  });
});
on('GET', '/api/backups/restore/runs', ({}, url) => {
  const limit = Number(url.searchParams.get('limit') ?? '20');
  return ok<Res<typeof BackupsApi.fetchRestoreRuns>>(db.restoreRuns.slice(0, limit));
});

on('GET', '/api/backups/jobs/active', ({}, url) => {
  const serverId = url.searchParams.get('serverId');
  const jobs = serverId
    ? db.backupActiveJobs.filter((j) => j.serverId === serverId)
    : db.backupActiveJobs;
  return ok<Res<typeof BackupsApi.fetchActiveBackupJobs>>(jobs);
});
on('GET', '/api/backups/jobs/:jobId', ({ jobId }) => {
  const job = db.backupActiveJobs.find((j) => j.id === jobId);
  if (!job) return fail('NOT_FOUND', 'Джоба не найдена', 404);
  return ok<Res<typeof BackupsApi.fetchBackupJob>>(job);
});

on('GET', '/api/backups/health/summary', () =>
  ok<Res<typeof BackupsApi.fetchHealthSummary>>(db.backupHealth),
);
on('GET', '/api/backups/alerts/config', () =>
  ok<Res<typeof BackupsApi.fetchAlertsConfig>>(db.alertsConfig),
);
on('PUT', '/api/backups/alerts/config', async (_p, _u, init) => {
  await mutationDelay();
  const body = await readBody<{ deadmanUrl?: string; webhookUrl?: string }>(init);
  if (body.deadmanUrl !== undefined) db.alertsConfig.deadmanUrl = body.deadmanUrl;
  if (body.webhookUrl !== undefined) db.alertsConfig.webhookUrl = body.webhookUrl;
  return ok<Res<typeof BackupsApi.saveAlertsConfig>>({
    deadmanConfigured: Boolean(db.alertsConfig.deadmanUrl),
    webhookConfigured: Boolean(db.alertsConfig.webhookUrl),
  });
});
on('POST', '/api/backups/alerts/test', async () => {
  await mutationDelay();
  return ok<Res<typeof BackupsApi.testAlertChannels>>({
    deadman: db.alertsConfig.deadmanUrl ? true : null,
    webhook: db.alertsConfig.webhookUrl ? true : null,
  });
});
on('POST', '/api/backups/health-token', async () => {
  await mutationDelay();
  return ok<Res<typeof BackupsApi.generateHealthToken>>({
    token: Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join(''),
  });
});
on('GET', '/api/backups/owner-key', () => ok<Res<typeof BackupsApi.fetchOwnerKey>>(db.ownerKey));
on('PUT', '/api/backups/owner-key', async (_p, _u, init) => {
  await mutationDelay();
  const body = await readBody<{ publicKey: string }>(init);
  db.ownerKey.publicKey = body.publicKey;
  db.ownerKey.configured = body.publicKey.length > 0;
  return ok<Res<typeof BackupsApi.saveOwnerKey>>({ configured: db.ownerKey.configured });
});
on('POST', '/api/backups/seal-passwords', async () => {
  await mutationDelay();
  return ok<Res<typeof BackupsApi.sealAllPasswords>>({
    sealed: ['backup_s3_secret_key', 'backup_passphrase'],
    skipped: [],
  });
});

/* ═══════════════════════════ PROJECTS ════════════════════════════════ */

function toProjectDetail(project: Project) {
  const projectServices = db.services[project.id] ?? [];
  const server = db.servers.find((s) => s.id === project.serverId) ?? null;
  return {
    ...project,
    domains: db.domains[project.id] ?? [],
    services: projectServices,
    server: server
      ? { id: server.id, name: server.name, host: server.host, profile: server.profile }
      : null,
    envStale: false,
  };
}

on('GET', '/api/projects', () => ok<Res<typeof ProjectsApi.fetchProjects>>(db.projects));
on('GET', '/api/projects/branches', () =>
  ok<Res<typeof ProjectsApi.fetchBranches>>({
    defaultBranch: 'main',
    branches: ['main', 'develop', 'feature/redesign'],
  }),
);
on('POST', '/api/projects/detect', async (_p, _u, init) => {
  await mutationDelay();
  const body = await readBody<{ repo_url?: string; branch?: string; root_dir?: string }>(init);
  const repo = (body.repo_url ?? '').toLowerCase();
  const isPython = repo.includes('bot') || repo.includes('py');
  const detected: DetectResult = isPython
    ? {
        framework: 'static',
        // A python bot is a worker: no framework can say that, runtime/role can.
        runtime: 'python',
        role: 'worker',
        buildCmd: null,
        startCmd: 'python -m app.main',
        outputDir: '',
        rootDir: body.root_dir ?? null,
        sources: {
          framework: 'fallback',
          runtime: 'detected',
          role: 'detected',
          buildCmd: 'fallback',
          startCmd: 'detected',
          outputDir: 'fallback',
          rootDir: body.root_dir ? 'user' : null,
        },
        configWarning: null,
        nothingDetected: false,
      }
    : {
        framework: 'astro-static',
        runtime: 'static',
        role: 'web',
        buildCmd: 'pnpm build',
        startCmd: null,
        outputDir: 'dist',
        rootDir: body.root_dir ?? null,
        sources: {
          framework: 'detected',
          runtime: 'detected',
          role: 'detected',
          buildCmd: 'detected',
          startCmd: 'detected',
          outputDir: 'detected',
          rootDir: body.root_dir ? 'user' : null,
        },
        configWarning: null,
        nothingDetected: false,
      };
  return ok<Res<typeof ProjectsApi.detectFramework>>(detected);
});
on('POST', '/api/projects/detect-services', async () => {
  await mutationDelay();
  const found: DetectedService[] = [
    {
      name: 'app',
      runtime: 'node',
      role: 'web',
      rootDir: 'app',
      buildCmd: 'pnpm build',
      startCmd: 'pnpm start',
      outputDir: null,
      framework: 'astro-ssr',
    },
    {
      name: 'worker',
      runtime: 'node',
      role: 'worker',
      rootDir: 'worker',
      buildCmd: 'pnpm build',
      startCmd: 'node dist/index.js',
      outputDir: null,
      framework: undefined,
    },
  ];
  return ok<Res<typeof ProjectsApi.detectServices>>({ services: found });
});
on('POST', '/api/projects', async (_p, _u, init) => {
  await mutationDelay();
  const body = await readBody<{
    name?: string;
    repoUrl?: string;
    branch?: string;
    domain?: string;
    serverId?: string;
    skipInitialDeploy?: boolean;
  }>(init);
  const id = (body.name ?? `project-${Math.random().toString(36).slice(2, 6)}`).toLowerCase();
  const project: Project = {
    id,
    name: body.name ?? id,
    serverId: body.serverId ?? db.SRV_LOCAL,
    clientId: null,
    repoUrl: body.repoUrl ?? 'https://github.com/example/example',
    branch: body.branch ?? 'main',
    domain: body.domain ?? null,
    kind: 'static',
    runtime: 'systemd',
    appRuntime: 'static',
    role: 'web',
    port: null,
    framework: 'astro-static',
    buildCmd: 'pnpm build',
    startCmd: null,
    outputDir: 'dist',
    rootDir: null,
    baseDir: `/srv/frostdeploy/sites/${id}`,
    deployTarget: null,
    serviceName: `fd-${id}`,
    currentSha: null,
    caddyExtra: null,
    extraPath: null,
    unixUser: `fd-${id}`,
    runUser: null,
    limitNofile: null,
    memMax: null,
    cpuQuota: null,
    hasPortalAccess: false,
    autoDeploy: false,
    autoDeployBranch: null,
    hasWebhookSecret: false,
    status: 'created',
    createdAt: db.iso(0),
    updatedAt: db.iso(0),
  };
  db.projects.unshift(project);
  db.services[id] = [
    {
      id: `svc-${id}-app`,
      projectId: id,
      name: 'app',
      runtime: 'static',
      role: 'web',
      rootDir: null,
      buildCmd: 'pnpm build',
      install: 'pnpm install --frozen-lockfile',
      outputDir: 'dist',
      startCmd: null,
      healthcheckPath: '/',
      port: null,
      serviceName: `fd-${id}`,
      sortOrder: 0,
      domain: project.domain,
      memMax: null,
      cpuQuota: null,
      limitNofile: null,
      extraPath: null,
      nodeVersion: null,
      pythonVersion: null,
      status: 'created',
      createdAt: db.iso(0),
      updatedAt: db.iso(0),
    },
  ];
  db.domains[id] = [];
  db.envVars[id] = [];
  db.deployments[id] = [];

  let deployQueued = false;
  if (!body.skipInitialDeploy) {
    const dep = createBuildingDeployment(id, 'a'.repeat(40), 'Первый коммит', 'manual');
    deployQueued = Boolean(dep);
  }
  return ok<Res<typeof ProjectsApi.createProject>>({ ...project, deployQueued });
});
on('GET', '/api/projects/:id', ({ id }) => {
  const project = db.projects.find((p) => p.id === id);
  if (!project) return fail('NOT_FOUND', 'Проект не найден', 404);
  return ok<Res<typeof ProjectsApi.fetchProject>>(toProjectDetail(project));
});
on('PUT', '/api/projects/:id', async ({ id }, _u, init) => {
  await mutationDelay();
  const project = db.projects.find((p) => p.id === id);
  if (!project) return fail('NOT_FOUND', 'Проект не найден', 404);
  const body = await readBody<Partial<Project>>(init);
  Object.assign(project, body, { updatedAt: db.iso(0) });
  return ok<Res<typeof ProjectsApi.updateProject>>(project);
});
on('DELETE', '/api/projects/:id', async ({ id }) => {
  await mutationDelay();
  const idx = db.projects.findIndex((p) => p.id === id);
  if (idx >= 0) db.projects.splice(idx, 1);
  delete db.services[id];
  delete db.domains[id];
  delete db.envVars[id];
  delete db.deployments[id];
  return ok<Res<typeof ProjectsApi.deleteProject>>({ deleted: true });
});

/** Автор по содержимому коммита — витринный владелец для обычной работы, бот для chore/deps. */
function commitAuthor(message: string | null): string {
  const m = (message ?? '').toLowerCase();
  if (m.startsWith('chore:') || m.includes('зависимост')) return 'dependabot[bot]';
  return 'a.frost';
}

on('GET', '/api/projects/:id/commits', ({ id }) => {
  const deploys = db.deployments[id] ?? [];
  const commits = deploys.map((d) => ({
    sha: d.commitSha,
    message: d.commitMsg ?? '(без сообщения)',
    author: commitAuthor(d.commitMsg),
    date: d.createdAt,
  }));
  if (commits.length === 0) {
    commits.push({
      sha: 'a'.repeat(40),
      message: 'Первый коммит',
      author: 'a.frost',
      date: db.iso(0),
    });
  }
  return ok<Res<typeof ProjectsApi.fetchCommits>>(commits);
});

on('GET', '/api/projects/:id/env', ({ id }, url) => {
  const serviceId = url.searchParams.get('serviceId');
  const vars = db.envVars[id] ?? [];
  return ok<Res<typeof ProjectsApi.fetchEnvVars>>(
    serviceId
      ? vars.filter((v) => v.serviceId === serviceId)
      : vars.filter((v) => v.serviceId === null),
  );
});
on('PUT', '/api/projects/:id/env', async ({ id }, url, init) => {
  await mutationDelay();
  const serviceId = url.searchParams.get('serviceId');
  const body =
    await readBody<
      Array<{ key: string; value: string; isSecret: boolean; buildExposed?: boolean }>
    >(init);
  const existing = db.envVars[id] ?? [];
  const untouched = existing.filter((v) =>
    serviceId ? v.serviceId !== serviceId : v.serviceId !== null,
  );
  const next: EnvVariable[] = body.map((v, i) => ({
    id: `env-${id}-${serviceId ?? 'shared'}-${i}`,
    projectId: id,
    serviceId: serviceId ?? null,
    key: v.key,
    value: v.isSecret ? '••••••••' : v.value,
    isSecret: v.isSecret,
    buildExposed: v.buildExposed,
    createdAt: db.iso(0),
    updatedAt: db.iso(0),
  }));
  db.envVars[id] = [...untouched, ...next];
  return ok<Res<typeof ProjectsApi.updateEnvVars>>(next);
});
on('GET', '/api/projects/:id/env/reveal', ({ id }, url) => {
  const key = url.searchParams.get('key');
  const vars = db.envVars[id] ?? [];
  const found = vars.find((v) => v.key === key);
  return ok<Res<typeof ProjectsApi.revealEnvVar>>({
    value: found ? `demo-value-${found.key.toLowerCase()}` : '',
  });
});
on('GET', '/api/projects/:id/env/preview', ({ id }, url) => {
  const serviceId = url.searchParams.get('serviceId') ?? '';
  const shared = (db.envVars[id] ?? []).filter((v) => v.serviceId === null);
  const own = (db.envVars[id] ?? []).filter((v) => v.serviceId === serviceId);
  const vars = [
    ...shared.map((v) => ({
      key: v.key,
      value: v.isSecret ? '••••••••' : (v.value ?? ''),
      isSecret: v.isSecret,
      source: 'project' as const,
      buildExposed: Boolean(v.buildExposed),
      overridesShared: false,
      pending: false,
    })),
    ...own.map((v) => ({
      key: v.key,
      value: v.isSecret ? '••••••••' : (v.value ?? ''),
      isSecret: v.isSecret,
      source: 'service' as const,
      buildExposed: Boolean(v.buildExposed),
      overridesShared: shared.some((s) => s.key === v.key),
      pending: false,
    })),
  ];
  return ok<Res<typeof ProjectsApi.fetchEnvPreview>>({
    vars,
    file: { available: false, warning: null, reason: 'absent' },
  });
});

on('PUT', '/api/projects/:id/domain', async ({ id }, _u, init) => {
  await mutationDelay();
  const project = db.projects.find((p) => p.id === id);
  if (!project) return fail('NOT_FOUND', 'Проект не найден', 404);
  const body = await readBody<{ domain: string }>(init);
  project.domain = body.domain;
  const list = db.domains[id] ?? (db.domains[id] = []);
  list.push({
    id: `dom-${id}-${list.length + 1}`,
    projectId: id,
    domain: body.domain,
    isPrimary: list.length === 0,
    sslStatus: 'pending',
    verifiedAt: null,
    createdAt: db.iso(0),
    updatedAt: db.iso(0),
  });
  return ok<Res<typeof ProjectsApi.setProjectDomain>>(project);
});
on('DELETE', '/api/projects/:id/domain', async ({ id }, url) => {
  await mutationDelay();
  const domain = url.searchParams.get('domain');
  const list = db.domains[id] ?? [];
  const idx = domain ? list.findIndex((d) => d.domain === domain) : 0;
  const removed = idx >= 0 ? list.splice(idx, 1)[0] : undefined;
  return ok<Res<typeof ProjectsApi.removeProjectDomain>>({
    removed: removed?.domain ?? domain ?? '',
  });
});
on('PATCH', '/api/projects/:id/domain/redirect', async (_params, _u, init) => {
  await mutationDelay();
  const body = await readBody<{
    domain: string;
    redirectTo: string | null;
    redirectStatus: number;
  }>(init);
  const result: CustomDomain = {
    domain: body.domain,
    redirectTo: body.redirectTo,
    redirectStatus: body.redirectStatus,
  };
  return ok<Res<typeof ProjectsApi.setDomainRedirect>>(result);
});
on('GET', '/api/projects/:id/addresses', ({ id }) => {
  const project = db.projects.find((p) => p.id === id);
  const server = project ? db.servers.find((s) => s.id === project.serverId) : undefined;
  const projectServices = db.services[id] ?? [];
  const addresses: ProjectAddresses = {
    platform: project ? `${project.name}.${db.PLATFORM_DOMAIN}` : null,
    platformReachable: true,
    custom: (db.domains[id] ?? []).map((d) => ({
      domain: d.domain,
      redirectTo: null,
      redirectStatus: 308,
    })),
    serverIp: server?.publicIp ?? db.LOCAL_SERVER_IP,
    all: [project?.domain, `${project?.name}.${db.PLATFORM_DOMAIN}`].filter((v): v is string =>
      Boolean(v),
    ),
    services: projectServices
      .filter((s) => s.role === 'web')
      .map((s) => ({
        name: s.name,
        address:
          s.domain ??
          (s.name === 'app'
            ? (project?.domain ?? null)
            : `${s.name}.${project?.name ?? ''}.${db.PLATFORM_DOMAIN}`),
        // ROADMAP §9.3: у не-primary сервиса есть выводимый поддомен.
        platformAddress:
          s.name === 'app'
            ? `${project?.name ?? ''}.${db.PLATFORM_DOMAIN}`
            : `${s.name}.${project?.name ?? ''}.${db.PLATFORM_DOMAIN}`,
      })),
  };
  return ok<Res<typeof ProjectsApi.fetchProjectAddresses>>(addresses);
});
on('GET', '/api/projects/:id/dns-records', ({ id }) => {
  const project = db.projects.find((p) => p.id === id);
  return ok<Res<typeof ProjectsApi.fetchProjectDnsRecords>>({
    domain: project?.domain ?? '',
    serverIp: db.LOCAL_SERVER_IP,
    records: [
      {
        type: 'A',
        name: '@',
        value: db.LOCAL_SERVER_IP,
        description: 'Апекс-домен → сервер проекта',
      },
      { type: 'CNAME', name: 'www', value: project?.domain ?? '', description: 'www → апекс' },
    ],
  });
});
on('POST', '/api/projects/:id/dns-verify', async ({ id }) => {
  await mutationDelay();
  const project = db.projects.find((p) => p.id === id);
  const readiness: DomainReadiness = {
    domain: project?.domain ?? '',
    expectedIp: db.LOCAL_SERVER_IP,
    dns: { state: 'ok', detail: 'A-запись указывает на сервер', actualIp: db.LOCAL_SERVER_IP },
    certificate: {
      state: 'ok',
      detail: 'Выпущен Let’s Encrypt',
      issuer: "Let's Encrypt",
      expiresAt: db.iso(60 * 24 * 3600_000),
    },
    https: { state: 'ok', detail: 'Отвечает 200', status: 200 },
    ready: true,
  };
  return ok<Res<typeof ProjectsApi.verifyProjectDns>>({
    verified: true,
    sslStatus: 'active',
    actualIp: db.LOCAL_SERVER_IP,
    expectedIp: db.LOCAL_SERVER_IP,
    readiness,
  });
});
/* Трафик, сертификаты и база — три экрана, которые до этого молча
   показывали пустоту: `install.ts` не знал роутов и отдавал `null`. */
on('GET', '/api/projects/:id/traffic', ({ id }, url) => {
  const days = Number(url.searchParams.get('days') ?? 7);
  const stats = db.traffic[id] ?? [];
  return ok<Res<typeof ProjectsApi.fetchProjectTraffic>>({
    stats: stats.slice(-Math.max(1, Math.min(days, stats.length))),
  });
});

on('GET', '/api/projects/:id/certificates', ({ id }) =>
  ok<Res<typeof ProjectsApi.fetchProjectCertificates>>({ certificates: db.certificates[id] ?? [] }),
);

/**
 * Покрытие репозитория установкой GitHub App (ROADMAP §3.35). В витрине App
 * установлен и покрывает все вымышленные репозитории, кроме одного — иначе
 * посетитель не увидел бы вторую половину карточки автодеплоя, ради которой
 * маршрут и заводили. `covers: null` («выяснить не удалось») здесь не нужен:
 * это состояние недоступного GitHub, а витрине изображать сбой сети незачем.
 */
on('GET', '/api/projects/:id/github-app-coverage', ({ id }) => {
  const project = db.projects.find((p) => p.id === id);
  const covered = !!project && db.githubAppRepos.some((r) => project.repoUrl.endsWith(r.fullName));
  return ok<Res<typeof ProjectsApi.fetchGithubAppCoverage>>({
    covers: covered,
    reason: covered ? null : 'no-app',
  });
});

/**
 * Состояние превью (§3.12). Проект, которого нет в таблице, отвечает
 * `supported: false` — «браузера на хосте нет»: это ШТАТНОЕ состояние, и
 * витрине оно нужно показанным не меньше, чем удачный кадр.
 */
on('GET', '/api/projects/:id/screenshot/status', ({ id }) =>
  ok<Res<typeof ProjectsApi.fetchScreenshotStatus>>(db.screenshots[id] ?? db.screenshotUnsupported),
);

/**
 * Пересъёмка. Сервера за витриной нет, но и чужого секрета тут никто не
 * вводил (правило `showcase`, инвариант 16) — снимается СВОЯ вымышленная
 * страница, поэтому честно отвечаем «снято»: кадр остаётся прежним, а метка
 * съёмки и провал обновляются, и карточка на глазах перестаёт быть красной.
 */
on('POST', '/api/projects/:id/screenshot', async ({ id }) => {
  await mutationDelay();
  const next: Res<typeof ProjectsApi.captureScreenshot> = {
    ...(db.screenshots[id] ?? db.screenshotUnsupported),
    capturedAt: new Date().toISOString(),
    width: 1280,
    height: 800,
    failedAt: null,
    failure: null,
    supported: true,
  };
  db.screenshots[id] = next;
  return ok<Res<typeof ProjectsApi.captureScreenshot>>(next);
});

on('GET', '/api/projects/:id/database', ({ id }, url) => {
  const database = db.databases[id] ?? null;
  // `health=1` — это SSH-заход на хост, и панель делает его только по кнопке.
  // Витрина отвечает тем же: без флага здоровья нет, с флагом оно совпадает
  // со статусом строки (расхождение — интересный баг, но выдумывать его на
  // демо нечестно).
  const health =
    url.searchParams.get('health') === '1' && database
      ? // §3.19: `listenAddresses` отдаём дословно, как отдал бы хелпер на хосте —
        // `null` тут значил бы «не спросили», а витрина как раз спросила.
        { ready: true, exists: true, listenAddresses: 'localhost' }
      : null;
  return ok<Res<typeof ProjectsApi.fetchProjectDatabase>>({ database, health });
});

on('POST', '/api/projects/:id/database', async ({ id }) => {
  await mutationDelay();
  const created: ManagedDatabase = {
    id: `db-${id}`,
    projectId: id,
    serverId: db.projects.find((p) => p.id === id)?.serverId ?? 'srv-fra-1',
    slug: id,
    engine: 'postgres',
    dbName: `fd_${id.replace(/-/g, '_')}`,
    dbUser: `fd_${id.replace(/-/g, '_')}`,
    status: 'ready',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  db.databases[id] = created;
  return ok<Res<typeof ProjectsApi.createProjectDatabase>>({
    database: created,
    envKey: 'DATABASE_URL',
    warning:
      'Переменная DATABASE_URL добавлена в окружение проекта. Работающий процесс её ещё не видит — она подхватится на следующем деплое.',
  });
});

on('DELETE', '/api/projects/:id/database', async ({ id }) => {
  await mutationDelay();
  db.databases[id] = null;
  return ok<Res<typeof ProjectsApi.deleteProjectDatabase>>({
    deleted: true,
    envKept: false,
    envKeptReason: null,
    warning: null,
  });
});

/*
 * §3.17/§3.18 — ротация пароля и восстановление из бэкапа.
 *
 * Обе кнопки за витриной ДЕЛАЮТ вещи на живом сервере: одна меняет креды
 * работающего сайта, вторая заменяет содержимое базы `pg_restore --clean`.
 * Сервера за демо нет, а нарисовать успех значило бы соврать в единственном
 * месте, где цена ошибки — данные. Отказ витрины по-русски объясняет это.
 *
 * Список снимков — наоборот, читающий и безобидный: показываем пустой, чтобы
 * диалог открылся и был виден целиком.
 */
on('POST', '/api/projects/:id/database/password', async () => {
  await mutationDelay();
  return showcase('смена пароля базы данных');
});

on('GET', '/api/projects/:id/database/snapshots', () =>
  ok<Res<typeof ProjectsApi.fetchProjectDatabaseSnapshots>>([]),
);

on('POST', '/api/projects/:id/database/restore/dry-run', async () => {
  await mutationDelay();
  return showcase('проверка снимка для восстановления базы');
});

on('POST', '/api/projects/:id/database/restore', async () => {
  await mutationDelay();
  return showcase('восстановление базы данных из бэкапа');
});

/* Вебхук-секрет — тоже секрет: витрина его не выдаёт и не отзывает. */
on('POST', '/api/projects/:id/webhook-secret', async () => {
  await mutationDelay();
  return showcase('выпуск секрета вебхука');
});
on('DELETE', '/api/projects/:id/webhook-secret', async () => {
  await mutationDelay();
  return showcase('отзыв секрета вебхука');
});

on('GET', '/api/projects/:id/ssl-status', ({ id }) => {
  const project = db.projects.find((p) => p.id === id);
  return ok<Res<typeof ProjectsApi.fetchProjectSslStatus>>({
    sslStatus: project?.domain ? 'active' : 'pending',
    domain: project?.domain ?? '',
  });
});
on('POST', '/api/projects/:id/portal-key', async ({ id }) => {
  await mutationDelay();
  const project = db.projects.find((p) => p.id === id);
  if (project) project.hasPortalAccess = true;
  return ok<Res<typeof ProjectsApi.issuePortalKey>>({
    apiKey: `fdpk_demo_${Math.random().toString(36).slice(2, 12)}`,
  });
});
on('DELETE', '/api/projects/:id/portal-key', async ({ id }) => {
  await mutationDelay();
  const project = db.projects.find((p) => p.id === id);
  if (project) project.hasPortalAccess = false;
  return ok<Res<typeof ProjectsApi.revokePortalKey>>({ revoked: true });
});
on('POST', '/api/projects/:id/grant-access', async ({ id }, _u, init) => {
  await mutationDelay();
  const project = db.projects.find((p) => p.id === id);
  const body = await readBody<{ email: string }>(init);
  if (project) project.hasPortalAccess = true;
  return ok<Res<typeof ProjectsApi.grantAccess>>({
    email: body.email,
    password: `demo-${Math.random().toString(36).slice(2, 10)}`,
    portalUrl: `https://${db.PORTAL_DOMAIN}`,
  });
});

on('GET', '/api/projects/:id/services', ({ id }) =>
  ok<Res<typeof ServicesApi.fetchServices>>(db.services[id] ?? []),
);
on('POST', '/api/projects/:id/services', async ({ id }, _u, init) => {
  await mutationDelay();
  const body = await readBody<Partial<Service> & { name: string }>(init);
  const service: Service = {
    id: `svc-${id}-${body.name}`,
    projectId: id,
    name: body.name,
    runtime: body.runtime ?? 'node',
    role: body.role ?? 'worker',
    rootDir: body.rootDir ?? null,
    buildCmd: body.buildCmd ?? null,
    install: body.install ?? 'pnpm install --frozen-lockfile',
    outputDir: body.outputDir ?? null,
    startCmd: body.startCmd ?? null,
    healthcheckPath: body.healthcheckPath ?? '/',
    port: null,
    serviceName: `fd-${id}-${body.name}`,
    // В КОНЕЦ списка — как `createService` на сервере: сервис, заведённый
    // руками, не отбирает платформенный адрес у работающего primary.
    sortOrder: (db.services[id]?.length ?? 0) + 1,
    domain: null,
    memMax: null,
    cpuQuota: null,
    limitNofile: null,
    extraPath: null,
    nodeVersion: body.runtime === 'node' ? '22' : null,
    pythonVersion: body.runtime === 'python' ? '3.12' : null,
    status: 'created',
    createdAt: db.iso(0),
    updatedAt: db.iso(0),
  };
  (db.services[id] ??= []).push(service);
  return ok<Res<typeof ServicesApi.createService>>(service);
});
/**
 * §9.6. Перестановка сервисов — своя, витринная: посетитель не вводил ни
 * секрета, ни чужого адреса, а результат виден на экране сразу. Порядок
 * реально применяется к фикстурам, чтобы карточка не «откатывалась» после
 * сохранения.
 */
on('PUT', '/api/projects/:id/services/order', async ({ id }, _u, init) => {
  await mutationDelay();
  const list = db.services[id] ?? [];
  const { serviceIds } = await readBody<{ serviceIds: string[] }>(init);
  const reordered = serviceIds
    .map((sid) => list.find((s) => s.id === sid))
    .filter((s): s is Service => !!s);
  if (reordered.length !== list.length) {
    return fail('BAD_REQUEST', 'Список сервисов неполный', 400);
  }
  reordered.forEach((service, index) => {
    service.sortOrder = index;
  });
  db.services[id] = reordered;
  return ok<Res<typeof ServicesApi.reorderServices>>(reordered);
});
on('PATCH', '/api/projects/:id/services/:serviceId', async ({ id, serviceId }, _u, init) => {
  await mutationDelay();
  const service = (db.services[id] ?? []).find((s) => s.id === serviceId);
  if (!service) return fail('NOT_FOUND', 'Сервис не найден', 404);
  const body = await readBody<Partial<Service>>(init);
  Object.assign(service, body, { updatedAt: db.iso(0) });
  return ok<Res<typeof ServicesApi.updateService>>(service);
});
on('DELETE', '/api/projects/:id/services/:serviceId', async ({ id, serviceId }) => {
  await mutationDelay();
  const list = db.services[id] ?? [];
  const idx = list.findIndex((s) => s.id === serviceId);
  if (idx >= 0) list.splice(idx, 1);
  return ok<Res<typeof ServicesApi.deleteService>>({ deleted: true });
});
on('GET', '/api/projects/:id/services/:serviceId/unit-status', ({ id, serviceId }) => {
  const service = (db.services[id] ?? []).find((s) => s.id === serviceId);
  if (!service || service.runtime === 'static')
    return ok<Res<typeof ServicesApi.fetchServiceUnitStatus>>({
      unit: null,
      reason: 'static' as const,
    });
  return ok<Res<typeof ServicesApi.fetchServiceUnitStatus>>({
    unit: {
      activeState: service.status === 'error' ? 'failed' : 'active',
      subState: service.status === 'error' ? 'failed' : 'running',
      nRestarts: service.status === 'error' ? 3 : 0,
      memoryBytes: 84 * 1024 * 1024,
      activeSince: db.iso(-2 * 3600_000),
    },
  });
});

/* ═══════════════════════════ DEPLOYS ═════════════════════════════════ */

on('GET', '/api/projects/:id/deployments', ({ id }, url) => {
  const page = Number(url.searchParams.get('page') ?? '1');
  const perPage = Number(url.searchParams.get('perPage') ?? '15');
  const items = db.deployments[id] ?? [];
  const start = (page - 1) * perPage;
  return ok<Res<typeof DeploysApi.fetchDeployments>>({
    items: items.slice(start, start + perPage),
    total: items.length,
    page,
    perPage,
    totalPages: Math.max(1, Math.ceil(items.length / perPage)),
  });
});
on('GET', '/api/projects/:id/deployments/:deployId', ({ id, deployId }) => {
  const dep = (db.deployments[id] ?? []).find((d) => d.id === deployId);
  if (!dep) return fail('NOT_FOUND', 'Деплой не найден', 404);
  return ok<Res<typeof DeploysApi.fetchDeployment>>(dep);
});
on('POST', '/api/projects/:id/deployments/:deployId/cancel', async ({ id, deployId }) => {
  await mutationDelay();
  const dep = (db.deployments[id] ?? []).find((d) => d.id === deployId);
  if (!dep) return fail('NOT_FOUND', 'Деплой не найден', 404);
  const wasQueued = dep.status === 'queued';
  cancelLiveDeploy(id, deployId);
  return ok<Res<typeof DeploysApi.cancelDeployment>>(
    wasQueued ? { cancelled: true } : { cancelling: true },
  );
});

on('POST', '/api/projects/:id/deploy', async ({ id }) => {
  const dep = createBuildingDeployment(id);
  // 200 = «поток запущен»: реальный клиент не читает тело, только заголовок.
  return new Response(null, {
    status: 200,
    headers: dep ? { 'X-Deployment-Id': dep.id } : {},
  });
});
on('POST', '/api/projects/:id/rollback/:sha', async ({ id, sha }) => {
  const dep = createBuildingDeployment(id, sha, `Откат на ${sha.slice(0, 7)}`, 'rollback');
  return json({ success: true, data: { deploymentId: dep?.id ?? null } });
});

/* ═══════════════════════════ fetch dispatch ═══════════════════════════ */

async function handleFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const rawUrl =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (!rawUrl.startsWith('/api/') && !rawUrl.includes('/api/')) {
    // Не наш урл (шрифты, favicon и т.п.) — отдаём реальному fetch.
    return realFetch(input, init);
  }
  const url = new URL(rawUrl, window.location.origin);
  const method = (init?.method ?? 'GET').toUpperCase();
  const match = matchRoute(method, url.pathname);
  if (!match) return unknown(method, url.pathname);
  try {
    return await match.route.handler(match.params, url, init);
  } catch (e) {
    console.error(`[demo] обработчик ${method} ${url.pathname} упал:`, e);
    return fail('DEMO_ERROR', 'Ошибка демо-фикстуры (см. консоль)', 500);
  }
}

let realFetch: typeof window.fetch;

/* ═══════════════════════════ live deploy engine ═══════════════════════ */

interface ScriptedEvent {
  gapMs: number;
  event: Record<string, unknown> & { type: string };
}

/**
 * Сервис, чей ЖИВОЙ деплой в демо всегда падает — раньше это был bot
 * многосервисного проекта, но он же теперь единственный многосервисный
 * showcase-проект (atlas) для кадра «02-deploy» в README: живой деплой на
 * нём должен собираться и зеленеть, не падать на каждом клике «Деплой».
 * Провал по-прежнему демонстрируется — исторический деплой `atlas-4` в
 * fixtures.ts (падает на healthcheck bot) — просто не как ЖИВОЙ повтор.
 * `projectId: null` не совпадёт ни с одним проектом — отключено.
 */
const ALWAYS_FAILS = { projectId: null as string | null, serviceName: 'bot' };

function stepEvent(step: DeployStep, status: StepStatus, service?: string, message?: string) {
  return { type: 'step', step, status, service, message, timestamp: new Date().toISOString() };
}
function logEvent(message: string, service?: string) {
  return { type: 'log', message, service, timestamp: new Date().toISOString() };
}
function statusEvent(message: string) {
  return { type: 'status', message, timestamp: new Date().toISOString() };
}

function buildScript(
  project: Project,
  deployment: Deployment,
  servicesList: Service[],
): ScriptedEvent[] {
  const events: ScriptedEvent[] = [];
  const push = (gapMs: number, event: ScriptedEvent['event']) => events.push({ gapMs, event });

  push(200, statusEvent('Деплой запущен'));
  push(350, stepEvent('fetch', 'running'));
  push(300, logEvent(`Клонирование ${project.repoUrl}@${project.branch}…`));
  push(400, stepEvent('fetch', 'success'));
  push(250, stepEvent('checkout', 'running'));
  push(300, logEvent(`Переключение на ${deployment.commitSha.slice(0, 7)}`));
  push(300, stepEvent('checkout', 'success'));

  const multi = servicesList.length >= 2;

  if (!multi) {
    const svc = servicesList[0];
    const runtime = svc?.runtime ?? 'static';
    const style = styleFor(runtime, svc?.name ?? 'app');
    const ctx: LogCtx = {
      runtime,
      style,
      install: svc?.install ?? 'pnpm install --frozen-lockfile',
      buildCmd: project.buildCmd,
      healthcheckPath: svc?.healthcheckPath ?? '/',
      unitName: project.serviceName ?? `fd-${project.id}`,
      projectId: project.id,
      sha: deployment.commitSha,
    };
    const projectSteps: DeployStep[] = ['install', 'build', 'sync', 'restart', 'healthcheck'];
    for (const step of projectSteps) {
      if (step === 'build' && runtime === 'static' && !project.buildCmd) {
        push(200, stepEvent(step, 'skipped'));
        continue;
      }
      push(300 + Math.random() * 200, stepEvent(step, 'running'));
      for (const line of contentLines(step, ctx)) {
        push(160 + Math.random() * 220, logEvent(line));
      }
      push(400 + Math.random() * 400, stepEvent(step, 'success'));
    }
    push(300, {
      type: 'complete',
      message: 'Деплой завершён успешно',
      timestamp: new Date().toISOString(),
    });
    return events;
  }

  // Многосервисный деплой. Порядок ЭТАПНЫЙ, а не посервисный: этап идёт
  // пачкой по всем сервисам сразу (install у всех → build у всех → …), а
  // внутри этапа каждый сервис несёт свою помеченную пару running/success.
  // Так устроен настоящий пайплайн — см. комментарий у `emitStep`,
  // server/src/pipeline/deploy-pipeline.ts: «named steps cover the whole
  // batch of services in one running/success pair».
  //
  // Раньше здесь сервисы шли по очереди (весь app, потом весь bot, потом
  // worker). Это и выглядело мёртво — несколько карточек «в процессе»
  // одновременно не появлялось НИКОГДА, — и вводило в заблуждение:
  // кадр §02-deploy уезжает в публичный README как заявление о продукте.
  const failing = project.id === ALWAYS_FAILS.projectId ? ALWAYS_FAILS.serviceName : null;
  const ctxOf = (svc: Service): LogCtx => ({
    runtime: svc.runtime,
    style: styleFor(svc.runtime, svc.name),
    install: svc.install,
    buildCmd: svc.buildCmd,
    healthcheckPath: svc.healthcheckPath,
    unitName: svc.serviceName,
    projectId: project.id,
    sha: deployment.commitSha,
  });

  const svcSteps: DeployStep[] = ['install', 'build', 'env', 'restart', 'healthcheck'];
  for (const step of svcSteps) {
    const active = servicesList.filter((svc) => !(step === 'build' && !svc.buildCmd));
    for (const svc of servicesList) {
      if (!active.includes(svc)) push(150, stepEvent(step, 'skipped', svc.name));
    }
    if (active.length === 0) continue;

    // Все сервисы входят в этап почти одновременно — короткие паузы, чтобы
    // карточки загорались «в процессе» одна за другой, а не разом.
    for (const svc of active) {
      push(250 + Math.random() * 250, stepEvent(step, 'running', svc.name));
    }

    // Строки сервисов перемежаются: в кадре несколько логов бегут
    // одновременно, каждый в своей карточке — ровно то, ради чего
    // консоль деплоя переделывалась.
    const queues = active.map((svc) => ({ svc, lines: [...contentLines(step, ctxOf(svc))] }));
    while (queues.some((q) => q.lines.length > 0)) {
      for (const q of queues) {
        const line = q.lines.shift();
        if (line !== undefined) push(300 + Math.random() * 350, logEvent(line, q.svc.name));
      }
    }

    for (const svc of active) {
      if (failing && svc.name === failing && step === 'healthcheck') {
        push(
          400,
          logEvent(
            `Healthcheck не прошёл: ${svc.healthcheckPath} → connection refused (3 попытки)`,
            svc.name,
          ),
        );
        push(200, stepEvent(step, 'failed', svc.name, 'Сервис не поднялся после рестарта'));
        push(250, {
          type: 'error',
          error: `Сервис «${svc.name}» не прошёл healthcheck — деплой остановлен`,
          message: `Сервис «${svc.name}» не прошёл healthcheck — деплой остановлен`,
          service: svc.name,
          timestamp: new Date().toISOString(),
        });
        return events;
      }
      push(450 + Math.random() * 400, stepEvent(step, 'success', svc.name));
    }
  }
  push(300, {
    type: 'complete',
    message: 'Деплой завершён успешно',
    timestamp: new Date().toISOString(),
  });
  return events;
}

/** Стиль вывода build-инструмента — определяет содержимое `contentLines` ниже. */
type LogStyle = 'astro' | 'next' | 'node' | 'python';

interface LogCtx {
  runtime: string;
  style: LogStyle;
  install: string;
  buildCmd: string | null;
  healthcheckPath: string;
  unitName: string;
  projectId: string;
  sha: string;
}

/**
 * Стиль вывода по рантайму/имени сервиса — не нужен отдельный флаг фреймворка
 * на `Service`: во всех фикстурах витрины единственный web-сервис называется
 * `app`, а node-фреймворк, если он есть, — Next.js (§ demo/fixtures.ts).
 */
function styleFor(runtime: string, serviceName: string): LogStyle {
  if (runtime === 'python') return 'python';
  if (runtime === 'static') return 'astro';
  return serviceName === 'app' ? 'next' : 'node';
}

/**
 * Содержательные строки лога живого деплоя — не просто «шаг начался/закончился»,
 * а то, что реально печатают `pnpm install`/`astro build`/`next build`/rsync/
 * systemd (§3 demo-panel-data-report.md: витринные скриншоты должны читаться
 * как настоящий CI-лог).
 */
function contentLines(step: DeployStep, ctx: LogCtx): string[] {
  const sha7 = ctx.sha.slice(0, 7);
  switch (step) {
    case 'install':
      if (ctx.style === 'python') {
        return [
          `$ ${ctx.install}`,
          'Collecting aiogram==3.13.1',
          'Successfully installed aiogram-3.13.1 aiohttp-3.10.11 pydantic-2.9.2 (+9 more)',
        ];
      }
      return [
        `$ ${ctx.install}`,
        'Progress: resolved 214, reused 208, downloaded 6, added 214, done',
      ];
    case 'build':
      if (!ctx.buildCmd) return [];
      if (ctx.style === 'astro') {
        return [`$ ${ctx.buildCmd}`, '[build] output target: static', '✓ Completed in 2.4s'];
      }
      if (ctx.style === 'next') {
        return [
          `$ ${ctx.buildCmd}`,
          '▲ Next.js 15.0.3',
          '✓ Compiled successfully',
          'Route (app)                              Size     First Load JS',
          '┌ ○ /                                     5.4 kB        101 kB',
        ];
      }
      return [`$ ${ctx.buildCmd}`, 'dist/index.js  38.2kb', '⚡ Done in 310ms'];
    case 'sync':
      return [
        `rsync -a --delete releases/${sha7}/ /srv/frostdeploy/sites/${ctx.projectId}/current/`,
        'sent 1.8M bytes  received 412 bytes  912.40K bytes/sec',
      ];
    case 'env':
      return ['Запись .env из зашифрованного хранилища (3 переменные)'];
    case 'restart':
      return ctx.runtime === 'static'
        ? ['systemctl reload caddy']
        : [
            `systemctl restart ${ctx.unitName}.service`,
            `● ${ctx.unitName}.service — active (running)`,
          ];
    case 'healthcheck':
      return [`GET ${ctx.healthcheckPath} → 200 OK (${12 + Math.round(Math.random() * 30)}ms)`];
    default:
      return [];
  }
}

interface LiveDeployState {
  deploymentId: string;
  projectId: string;
  emitted: Array<Record<string, unknown> & { type: string }>;
  finished: boolean;
  timers: ReturnType<typeof setTimeout>[];
  listeners: Set<DemoEventSource>;
}

const liveDeploys = new Map<string, LiveDeployState>();

function findActiveDeployment(projectId: string): Deployment | undefined {
  return (db.deployments[projectId] ?? []).find(
    (d) => d.status === 'queued' || d.status === 'building' || d.status === 'deploying',
  );
}

/** Создаёт «строящийся» деплой и (лениво) запускает для него живой скрипт. */
function createBuildingDeployment(
  projectId: string,
  sha?: string,
  message?: string,
  triggeredBy: Deployment['triggeredBy'] = 'manual',
): Deployment | null {
  const project = db.projects.find((p) => p.id === projectId);
  if (!project) return null;
  const commitSha =
    sha ?? Array.from({ length: 40 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  const dep: Deployment = {
    id: `dep-${projectId}-${Math.random().toString(36).slice(2, 8)}`,
    projectId,
    commitSha,
    commitMsg: message ?? 'Ручной деплой из демо-режима',
    status: 'building',
    logs: null,
    durationMs: null,
    error: null,
    triggeredBy,
    startedAt: db.iso(0),
    finishedAt: null,
    createdAt: db.iso(0),
  };
  (db.deployments[projectId] ??= []).unshift(dep);
  project.status = 'deploying';
  startLiveDeploy(projectId, dep);
  return dep;
}

function startLiveDeploy(projectId: string, deployment: Deployment): LiveDeployState {
  const existing = liveDeploys.get(deployment.id);
  if (existing) return existing;

  const project = db.projects.find((p) => p.id === projectId)!;
  const servicesList = db.services[projectId] ?? [];
  const script = buildScript(project, deployment, servicesList);

  const state: LiveDeployState = {
    deploymentId: deployment.id,
    projectId,
    emitted: [],
    finished: false,
    timers: [],
    listeners: new Set(),
  };
  liveDeploys.set(deployment.id, state);

  let elapsed = 0;
  script.forEach((item, idx) => {
    elapsed += item.gapMs;
    const timer = setTimeout(() => {
      if (state.finished) return;
      // Метку времени ставим В МОМЕНТ ОТПРАВКИ, а не при сборке сценария.
      // Весь скрипт строится заранее одним проходом, поэтому `new Date()`
      // внутри `logEvent`/`stepEvent` вычислялся до начала деплоя — и все
      // строки лога получали одно и то же время старта. Из-за этого лог
      // выглядел замершим, а длительность каждой карточки (она считается
      // по первой и последней строке группы) показывалась как «0ms».
      item.event.timestamp = new Date().toISOString();
      state.emitted.push(item.event);
      for (const listener of state.listeners) listener.dispatchDemoEvent(item.event);
      if (idx === script.length - 1) finishLiveDeploy(state, item.event);
    }, elapsed);
    state.timers.push(timer);
  });

  return state;
}

function finishLiveDeploy(
  state: LiveDeployState,
  lastEvent: Record<string, unknown> & { type: string },
): void {
  state.finished = true;
  const dep = (db.deployments[state.projectId] ?? []).find((d) => d.id === state.deploymentId);
  const project = db.projects.find((p) => p.id === state.projectId);
  const failed = lastEvent.type === 'error';
  const logs = state.emitted
    .filter((e) => e.type === 'log' || e.type === 'error')
    .map((e) => {
      const prefix = e.service ? `[${e.service as string}] ` : '';
      return `${prefix}${(e.message as string) ?? (e.error as string) ?? ''}`;
    })
    .join('\n');
  if (dep) {
    dep.status = failed ? 'failed' : 'success';
    dep.finishedAt = db.iso(0);
    dep.durationMs = Date.now() - new Date(dep.startedAt ?? dep.createdAt).getTime();
    dep.logs = logs || dep.logs;
    dep.error = failed ? ((lastEvent.error as string) ?? 'Деплой завершился ошибкой') : null;
  }
  if (project) {
    project.status = failed ? 'error' : 'active';
    if (!failed) project.currentSha = dep?.commitSha ?? project.currentSha;
    project.updatedAt = db.iso(0);
  }
  const svcList = db.services[state.projectId] ?? [];
  for (const svc of svcList) {
    if (failed && svc.name === (lastEvent.service as string | undefined)) {
      svc.status = 'error';
    } else if (svcList.length >= 2 && failed) {
      // Остальные сервисы многосервисного деплоя остались недособраны.
      svc.status = svc.status === 'error' ? svc.status : svc.status;
    } else {
      svc.status = 'active';
    }
  }
}

function cancelLiveDeploy(projectId: string, deployId: string): void {
  const state = liveDeploys.get(deployId);
  if (state && !state.finished) {
    state.finished = true;
    state.timers.forEach(clearTimeout);
    const cancelEvent = statusEvent('Отменено владельцем') as Record<string, unknown> & {
      type: string;
    };
    (cancelEvent as Record<string, unknown>).status = 'cancelled';
    for (const listener of state.listeners) listener.dispatchDemoEvent(cancelEvent);
  }
  const dep = (db.deployments[projectId] ?? []).find((d) => d.id === deployId);
  const project = db.projects.find((p) => p.id === projectId);
  if (dep) {
    dep.status = 'cancelled';
    dep.finishedAt = db.iso(0);
  }
  if (project) project.status = 'active';
}

/* ═══════════════════════════ EventSource shim ══════════════════════════ */

class DemoEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  readyState = DemoEventSource.CONNECTING;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  url: string;

  private projectId: string | null = null;
  /**
   * React 19 StrictMode double-invokes effects in dev: `useSSE` creates an
   * instance, then its cleanup calls `close()` SYNCHRONOUSLY (before the
   * `queueMicrotask`-deferred `attach()` below has run), then creates a
   * second instance for the real mount. Without this flag, the first
   * instance's `close()` is a no-op (it isn't registered as a listener
   * yet), and its `attach()` then runs anyway and registers it as a
   * zombie listener alongside the second, live instance — every event
   * gets delivered twice (visible as doubled error banners/log lines).
   * `close()` before `attach()` must permanently cancel the pending attach.
   */
  private closed = false;

  constructor(url: string, _init?: { withCredentials?: boolean }) {
    super();
    this.url = url;
    // Открывается асинхронно, как настоящий EventSource — иначе addEventListener
    // в вызывающем коде, навешенный сразу после `new EventSource(...)`, не
    // успел бы подписаться до первого события.
    queueMicrotask(() => this.attach());
  }

  private attach(): void {
    if (this.closed) return;
    const m = /\/api\/projects\/([^/]+)\/deploy\/stream/.exec(this.url);
    this.projectId = m?.[1] ?? null;
    this.readyState = DemoEventSource.OPEN;
    this.onopen?.(new Event('open'));
    this.dispatchEvent(new Event('open'));

    if (!this.projectId) return;
    const dep = findActiveDeployment(this.projectId);
    if (!dep) return; // нечего стримить — соединение просто висит открытым, как и в реальности

    const state = startLiveDeploy(this.projectId, dep);
    state.listeners.add(this);
    // Реплей уже отправленных событий — так реальный сервер восстанавливает
    // консоль, открытую посреди идущего деплоя.
    for (const event of state.emitted) this.dispatchDemoEvent(event);
    if (state.finished) {
      // Поток уже закончился до того, как эта вкладка подключилась.
      this.readyState = DemoEventSource.CLOSED;
    }
  }

  dispatchDemoEvent(event: Record<string, unknown> & { type: string }): void {
    const msg = new MessageEvent(event.type, { data: JSON.stringify(event) });
    this.onmessage?.(msg);
    this.dispatchEvent(msg);
    if (
      event.type === 'complete' ||
      event.type === 'error' ||
      (event.type === 'status' && event.status === 'cancelled')
    ) {
      this.readyState = DemoEventSource.CLOSED;
    }
  }

  close(): void {
    this.closed = true;
    this.readyState = DemoEventSource.CLOSED;
    for (const state of liveDeploys.values()) state.listeners.delete(this);
  }
}

/* ═══════════════════════════ фавиконки ══════════════════════════════ */

/**
 * Один маленький узнаваемый знак на проект (32×32, скруглённая подложка,
 * максимум 2 цвета, толстые формы) — читается в 16/20px, где панель их и
 * рисует (`SiteFavicon`, size 16/20/32). Инлайновый `data:image/svg+xml` —
 * никаких внешних URL.
 */
function svgFavicon(bg: string, glyph: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
    `<rect width="32" height="32" rx="7" fill="${bg}"/>` +
    glyph +
    `</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const WHITE = '#ffffff';

/** landing — восходящий треугольник: запуск/публикация лендинга. */
const ICON_LANDING = svgFavicon('#2563eb', `<polygon points="16,7 25,24 7,24" fill="${WHITE}"/>`);

/** shop — сумка покупателя: дужка-ручка + корпус. */
const ICON_SHOP = svgFavicon(
  '#ea580c',
  `<path d="M12 14C12 9.5 13.8 7 16 7s4 2.5 4 7" fill="none" stroke="${WHITE}" stroke-width="2.6" stroke-linecap="round"/>` +
    `<path d="M8.5 13.5h15l-1.4 12.3a2.2 2.2 0 0 1-2.2 1.9H12.1a2.2 2.2 0 0 1-2.2-1.9L8.5 13.5z" fill="${WHITE}"/>`,
);

/** studio-site — монограмма «S»: студия интерьеров. */
const ICON_STUDIO = svgFavicon(
  '#b45309',
  `<text x="16" y="23" font-family="Arial, Helvetica, sans-serif" font-size="20" font-weight="800" fill="${WHITE}" text-anchor="middle">S</text>`,
);

/** docs — угловые скобки «code/docs», как в спецификациях API. */
const ICON_DOCS = svgFavicon(
  '#0f766e',
  `<path d="M14 10 8 16 14 22" fill="none" stroke="${WHITE}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<path d="M18 10 24 16 18 22" fill="none" stroke="${WHITE}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`,
);

/** blog — монограмма «B». */
const ICON_BLOG = svgFavicon(
  '#7c3aed',
  `<text x="16" y="23" font-family="Arial, Helvetica, sans-serif" font-size="20" font-weight="800" fill="${WHITE}" text-anchor="middle">B</text>`,
);

/** atlas — ромб с «пробитым» центром: абстрактная метка на карте. */
const ICON_ATLAS = svgFavicon(
  '#059669',
  `<polygon points="16,6.5 25.5,16 16,25.5 6.5,16" fill="${WHITE}"/>` +
    `<circle cx="16" cy="16" r="3.4" fill="#059669"/>`,
);

/**
 * id проекта → готовая data-иконка.
 *
 * Ключ — id, а не домен: панель больше не ходит в `https://<домен>/favicon.ico`
 * из браузера, она отдаёт заранее скачанную иконку со своего роута
 * `/api/projects/:id/favicon` (server/src/services/favicon-service.ts).
 */
const FAVICONS_BY_PROJECT: Record<string, string> = {
  [db.PRJ_LANDING]: ICON_LANDING,
  [db.PRJ_SHOP]: ICON_SHOP,
  [db.PRJ_STUDIO]: ICON_STUDIO,
  [db.PRJ_DOCS]: ICON_DOCS,
  [db.PRJ_BLOG]: ICON_BLOG,
  [db.PRJ_ATLAS]: ICON_ATLAS,
};

/* ═══════════════════════ превью проектов (§3.12) ════════════════════ */

/**
 * Витринный «скриншот» главной страницы — схематичный макет сайта в том же
 * вьюпорте, в каком снимает панель (1280×800, `SCREENSHOT_VIEWPORT`).
 *
 * Настоящих сайтов у витрины нет и быть не должно: фикстуры — единственный
 * источник картинок публичного README, и тащить туда чужую страницу нельзя.
 * Схема же честно показывает то, ради чего превью и делалось: карточка
 * перестаёт быть одинаковой у всех проектов.
 */
function svgShot(accent: string, ground: string, kind: 'hero' | 'grid' | 'text'): string {
  const bar =
    `<rect width="1280" height="72" fill="${accent}"/>` +
    `<rect x="48" y="28" width="132" height="16" rx="8" fill="#ffffff" opacity=".92"/>` +
    [0, 1, 2]
      .map(
        (i) =>
          `<rect x="${960 + i * 84}" y="30" width="60" height="12" rx="6" fill="#ffffff" opacity=".55"/>`,
      )
      .join('');

  const body =
    kind === 'hero'
      ? `<rect x="120" y="180" width="520" height="44" rx="10" fill="${accent}" opacity=".85"/>` +
        `<rect x="120" y="248" width="700" height="20" rx="10" fill="#94a3b8" opacity=".5"/>` +
        `<rect x="120" y="284" width="580" height="20" rx="10" fill="#94a3b8" opacity=".35"/>` +
        `<rect x="120" y="356" width="180" height="48" rx="24" fill="${accent}"/>` +
        `<rect x="760" y="168" width="400" height="300" rx="16" fill="${accent}" opacity=".18"/>`
      : kind === 'grid'
        ? [0, 1, 2]
            .flatMap((row) =>
              [0, 1, 2].map(
                (col) =>
                  `<rect x="${120 + col * 348}" y="${168 + row * 200}" width="304" height="164" rx="14" fill="${accent}" opacity="${0.3 - row * 0.07}"/>`,
              ),
            )
            .join('')
        : `<rect x="120" y="168" width="240" height="520" rx="12" fill="${accent}" opacity=".16"/>` +
          [0, 1, 2, 3, 4, 5, 6]
            .map(
              (i) =>
                `<rect x="420" y="${176 + i * 56}" width="${720 - (i % 3) * 140}" height="18" rx="9" fill="#94a3b8" opacity=".45"/>`,
            )
            .join('');

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 800" width="1280" height="800">` +
    `<rect width="1280" height="800" fill="${ground}"/>${bar}${body}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/**
 * id проекта → готовый кадр. Ключи те же, что у `db.screenshots`: проект без
 * кадра в фикстуре состояния не должен внезапно получить картинку здесь.
 */
const SHOTS_BY_PROJECT: Record<string, string> = {
  [db.PRJ_LANDING]: svgShot('#2563eb', '#f8fafc', 'hero'),
  [db.PRJ_SHOP]: svgShot('#ea580c', '#fffbf5', 'grid'),
  [db.PRJ_DOCS]: svgShot('#0891b2', '#f7fbfc', 'text'),
};

/**
 * Перехватывает `src="/api/projects/:id/favicon"` (`SiteFavicon`,
 * ui/src/components/site-favicon.tsx) и `src="/api/projects/:id/screenshot"`
 * (`ProductionPreview`) на уровне DOM-сеттера — подменяет их встроенным SVG
 * витринного проекта. Через `window.fetch` это не сделать: картинку грузит сам
 * тег, минуя fetch.
 *
 * Подмена идёт на data-URI того же origin, поэтому canvas остаётся
 * «неотравленным» и выборка цветов для градиента превью работает в демо так
 * же, как в бою.
 *
 * У кадра в адресе есть метка версии (`?v=<capturedAt>`, снимает кэш браузера
 * после пересъёмки), поэтому строка сравнивается БЕЗ строки запроса — иначе
 * перехват промахивался бы ровно на тех проектах, у которых кадр есть.
 */
function installFaviconIntercept(): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  const nativeSet = descriptor?.set;
  const nativeGet = descriptor?.get;
  if (!nativeSet || !nativeGet) return; // окружение без обычного DOM (не должно случаться в браузере)

  Object.defineProperty(HTMLImageElement.prototype, 'src', {
    configurable: true,
    enumerable: descriptor.enumerable,
    get(this: HTMLImageElement) {
      return nativeGet.call(this);
    },
    set(this: HTMLImageElement, value: string) {
      const asset = /^\/api\/projects\/([^/?]+)\/(favicon|screenshot)(?:\?|$)/.exec(value);
      const id = asset ? decodeURIComponent(asset[1] ?? '') : '';
      const table = asset?.[2] === 'screenshot' ? SHOTS_BY_PROJECT : FAVICONS_BY_PROJECT;
      nativeSet.call(this, (asset ? table[id] : undefined) ?? value);
    },
  });
}

/* ═══════════════════════════ install ═══════════════════════════════ */

let installed = false;

/** Подменяет `window.fetch`/`window.EventSource`/`<img src>`-фавиконки. Идемпотентно. */
export function installDemo(): void {
  if (installed) return;
  installed = true;
  realFetch = window.fetch.bind(window);
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    handleFetch(input, init)) as typeof window.fetch;
  window.EventSource = DemoEventSource as unknown as typeof EventSource;
  installFaviconIntercept();

  console.info(
    '%c[Freim Deploy] витринный режим включён (VITE_DEMO=1) — сервера, БД и сети нет, все данные из ui/src/demo/fixtures.ts',
    'color:#9f7aea;font-weight:bold',
  );
}
