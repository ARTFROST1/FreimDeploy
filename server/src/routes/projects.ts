import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import { z } from 'zod/v3';
import { zValidator } from '../lib/validator.js';
import { projects, domains, services, servers, type DbClient } from '@fd/db';
import { eq, and, sql } from 'drizzle-orm';
import {
  createProjectSchema,
  updateProjectSchema,
  updateEnvVarsSchema,
  createServiceSchema,
  updateServiceSchema,
  reorderServicesSchema,
  safeRelPathSchema,
  dnsRecordsFor,
  isRedirectStatus,
  REDIRECT_STATUS_CODES,
  DEFAULT_REDIRECT_STATUS,
  pickPrimaryOf,
} from '@fd/shared';
import {
  listProjects,
  getProject,
  createProject,
  updateProject,
  deleteProject,
  ProjectHasDatabaseError,
  getProjectEnvVars,
  setProjectEnvVars,
  getDecryptedEnvVar,
  setPortalApiKey,
  revokePortalApiKey,
  setWebhookSecret,
  revokeWebhookSecret,
  getLocalServer,
} from '../services/project-service.js';
import {
  listServices,
  createService,
  updateService,
  reorderServices,
  deleteService,
  toServiceDto,
  getServiceUnitStatus,
} from '../services/service-service.js';
import {
  detectFramework,
  detectProjectServices,
  classifyDetectError,
  type DetectFailure,
} from '../services/detector-service.js';
import {
  mergeEnvPreview,
  platformEnvPreviewVars,
  readFrostdeployFileEnv,
} from '../services/env-preview.js';
import {
  getCommits,
  GitHubAuthError,
  repoReadableWith,
  GITHUB_AUTH_MESSAGE,
  getBranches,
  GithubApiError,
  parseGitHubUrl,
} from '../services/git-service.js';
import { validateRepoUrl } from '../pipeline/git.js';
import { envChangedSinceLastSuccess } from '../services/env-stale.js';
import { resolveGithubToken } from '../services/repo-credentials.js';
import { getGithubPat } from '../services/settings-service.js';
import { getGithubApp, repoAccessibleToInstallation } from '../services/github-app-service.js';
import { redactSecrets } from '../lib/executor/spawn.js';
import { portalAdminFetch, cmsDownErrorBody, getCmsStatus } from '../services/cms-service.js';
import { generateApiKey } from '../lib/crypto.js';
import {
  verifyDns,
  checkSslStatus,
  getServerIp,
  checkDomainReadiness,
} from '../services/proxy-service.js';
import { makePrivateKeyResolver } from '../services/ssh-key-service.js';
import {
  readProjectFavicon,
  refreshProjectFaviconInBackground,
} from '../services/favicon-service.js';
import {
  captureProjectScreenshot,
  readProjectScreenshot,
  screenshotStatus,
} from '../services/screenshot-service.js';
import {
  applyServerCaddyConfig,
  projectAddresses,
  platformAddress,
  serviceAddress,
  customDomains,
  customDomainRows,
  pickPrimaryService,
} from '../services/caddy-service.js';
import { addressOwner, platformAddressConflict } from '../services/address-registry.js';
import { certificatesForDomains, invalidateCertificateCache } from '../services/cert-service.js';
import { getProjectTrafficStats } from '../services/traffic-service.js';
import { resolveLatestCommit } from '../services/deploy-service.js';
import { enqueueDeploy } from '../queue/job-queue.js';
import type { WorkerRuntime } from '../queue/worker-bootstrap.js';
import { requirePermission, requireUser } from '../middleware/permissions.js';
import { recordAudit, AUDIT_EVENTS } from '../services/audit-service.js';
import { getClientIp } from '../middleware/ip-whitelist.js';

type Env = { Variables: { db: DbClient } };

/**
 * Runs a detect call (`detectFramework`/`detectProjectServices`) and turns
 * any throw into a classified `DetectFailure` instead of letting it fall
 * into the global `errorHandler` (Task 4: honest detection failures — see
 * `classifyDetectError`'s doc comment in detector-service.ts for why a bare
 * 500/401/403 is wrong here). The real underlying error — which can carry a
 * GitHub status line, but never the PAT itself — is logged (redacted) so a
 * misclassification or a genuinely new failure mode stays diagnosable from
 * the server logs even though the client only ever sees the classified,
 * generic-by-design message.
 */
async function runDetect<T>(
  routeLabel: string,
  fn: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; failure: DetectFailure }> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    const failure = classifyDetectError(err);
    console.error(
      `[${routeLabel}] classified as ${failure.code}: ${redactSecrets(
        err instanceof Error ? err.message : String(err),
      )}`,
    );
    return { ok: false, failure };
  }
}

/**
 * Покрывает ли установленный GitHub App этот репозиторий. Никогда не бросает:
 * «не знаем» и «не покрывает» для вызывающего одинаковы — оба означают, что
 * включать автодеплой самим нельзя.
 */
async function appCoversRepo(db: DbClient, repoUrl: string): Promise<boolean> {
  const app = getGithubApp(db);
  if (!app || app.installationId === null) return false;
  try {
    return await repoAccessibleToInstallation(db, repoUrl);
  } catch {
    return false;
  }
}

export function createProjectsRouter(runtime: WorkerRuntime) {
  const app = new Hono<Env>();

  // GET / — List all projects
  app.get('/', requirePermission('view'), (c) => {
    const db = c.get('db');
    const result = listProjects(db);
    return c.json({ success: true, data: result });
  });

  /**
   * Публичный IP СЕРВЕРА ПРОЕКТА — то, на что владелец направляет A-запись.
   *
   * `getServerIp()` спрашивает `ifconfig.me` С ХОСТА ПАНЕЛИ и потому всегда
   * отвечает адресом панели, кем бы ни был сервер проекта. Пока домен
   * платформы был один на установку, ошибка была невидима — все проекты и так
   * жили в зоне панели. С доменом на сервер (PLT-F22) это стало прямой
   * дезинформацией: инструкция «направьте запись сюда» называла бы чужую
   * машину, и сайт не открылся бы никогда.
   *
   * Берём `servers.public_ip` — его заполняет проверка сервера
   * (`POST /api/servers/:id/check`). Запасной путь остаётся ровно для
   * панельного хоста: у него колонка может быть пустой на свежей установке,
   * а спросить самого себя он как раз может.
   */
  async function serverIpFor(db: DbClient, serverId: string): Promise<string> {
    const row = db
      .select({ publicIp: servers.publicIp, isLocal: servers.isLocal })
      .from(servers)
      .where(eq(servers.id, serverId))
      .get();
    if (row?.publicIp) return row.publicIp;
    if (row && !row.isLocal) return '';
    return getServerIp();
  }

  // POST / — Create project
  app.post(
    '/',
    requirePermission('manage_projects'),
    zValidator('json', createProjectSchema),
    async (c) => {
      const db = c.get('db');
      const data = c.req.valid('json');

      // Имя проекта — это адрес: `<имя>.<домен платформы>` выводится из него и
      // начинает отвечать сразу. Если это имя уже кем-то занято (чужим своим
      // доменом, привязанным до правила о пространстве имён, адресом панели или
      // портала), в конфиг Caddy уехали бы две записи на один хост, и выиграла бы
      // та, что отрендерилась первой (QA F-37).
      // Сервер решается ЗДЕСЬ же, а не внутри проверки: он определяет, в какой
      // зоне окажется адрес проекта (PLT-F22), и это ровно та же резолюция,
      // что делает `createProject` ниже — разойдись они, проверка смотрела бы
      // не на тот сервер.
      const targetServerId = data.serverId ?? getLocalServer(db)?.id ?? '';
      const nameClash = platformAddressConflict(db, data.name, targetServerId);
      if (nameClash?.reason) {
        return c.json(
          {
            success: false,
            error: {
              code: 'CONFLICT',
              message: `Имя «${data.name}» занять нельзя: ${nameClash.reason}`,
            },
          },
          409,
        );
      }
      if (data.domain) {
        const owner = addressOwner(db, data.domain);
        if (owner.reason) {
          return c.json(
            { success: false, error: { code: 'CONFLICT', message: owner.reason } },
            409,
          );
        }
      }

      /**
       * Автодеплой включается САМ, когда репозиторий покрыт установленным
       * GitHub App (ROADMAP §3.25, решение владельца).
       *
       * Это именно ЗАПИСЬ `auto_deploy = 1`, а не тумблер, нарисованный
       * включённым: вебхук смотрит только на сохранённое значение, и
       * расхождение «на экране включено, в базе ноль» — ровно дефект QA F-1,
       * из-за которого владелец настраивал вебхук на GitHub и получал 401.
       *
       * Явный выбор владельца в форме не трогаем. Не удалось выяснить
       * покрытие (GitHub недоступен, ключ отозван) — оставляем выключенным:
       * включённый автодеплой, который молча не сработает, хуже выключенного,
       * который видно.
       */
      const autoDeployByApp = await appCoversRepo(db, data.repoUrl);

      let created;
      try {
        created = createProject(db, data);
      } catch (err) {
        if (err instanceof Error && err.message.includes('No available ports')) {
          return c.json({ success: false, error: { code: 'CONFLICT', message: err.message } }, 409);
        }
        throw err;
      }

      // Мастер про автодеплой не спрашивает, поэтому явного выбора владельца
      // здесь нет — решение принимает панель по факту покрытия репозитория
      // установленным GitHub App (`appCoversRepo`, ROADMAP §3.25). Пишем
      // ОТДЕЛЬНЫМ обновлением, а не расширением контракта создания:
      // `createProjectSchema` описывает то, что задаёт человек, а это — вывод
      // панели.
      if (autoDeployByApp) {
        updateProject(db, created.id, { autoDeploy: true });
        created = { ...created, autoDeploy: true };
      }

      // Build straight away rather than leaving the project sitting at "created"
      // with a button to press: everything needed is already known, and the address
      // it will be published under is derived from the name. Failing to resolve a
      // commit (bad URL, unreadable repo) must not undo the creation — the project
      // stays and the admin can deploy once the cause is fixed.
      //
      // `skipInitialDeploy` opts out of this entirely: the new-project wizard's
      // multi-service step sets it so the additional services (POST
      // /:id/services) can be created before anything deploys, then triggers
      // the deploy itself once they're in place.
      let queued = false;
      if (!data.skipInitialDeploy) {
        try {
          const latest = await resolveLatestCommit(db, created);
          enqueueDeploy(db, {
            projectId: created.id,
            serverId: created.serverId,
            sha: latest.sha,
            commitMsg: latest.message,
            triggeredBy: 'manual',
            force: false,
          });
          runtime.controller.wake();
          queued = true;
        } catch {
          /* reported to the client below; the project itself is created */
        }
      }

      return c.json({ success: true, data: { ...created, deployQueued: queued } }, 201);
    },
  );

  // POST /detect — Detect framework
  app.post(
    '/detect',
    requirePermission('manage_projects'),
    zValidator(
      'json',
      z.object({
        repo_url: z.string().url(),
        branch: z.string().optional(),
        // Prefixed onto every GitHub Contents API path in detector-service.ts
        // (scopedReader), so an unconstrained value could still probe
        // arbitrary paths in the repo via the API. `createProjectSchema.rootDir`
        // already had the guard; this route was simply missed (AUDIT LOW).
        root_dir: safeRelPathSchema.optional(),
      }),
    ),
    async (c) => {
      const db = c.get('db');
      const { repo_url, branch, root_dir } = c.req.valid('json');

      // QA F-7: the ONE credential entry point (services/repo-credentials.ts)
      // — GitHub App installation token when the App covers this repo, PAT
      // otherwise. Reading `getGithubPat` here meant detection went PAT-only
      // while deploys went through the App.
      const token = await resolveGithubToken(db, repo_url);

      const outcome = await runDetect('detect', () =>
        detectFramework(repo_url, branch, token, root_dir),
      );
      if (!outcome.ok) {
        // 422, never 401/403: the UI's api client redirects to /login on a
        // bare 401 with code SESSION_EXPIRED, which an upstream GitHub auth
        // failure must never trigger.
        return c.json(
          {
            success: false,
            error: { code: outcome.failure.code, message: outcome.failure.message },
          },
          422,
        );
      }
      return c.json({ success: true, data: outcome.value });
    },
  );

  // POST /detect-services — Multi-service repo scan (spec §10). Reads
  // manifests over the GitHub Contents API (no clone) and proposes a
  // services[] the wizard's "detected services" step shows for review/edit;
  // 0-1 results and the wizard behaves exactly like today.
  app.post(
    '/detect-services',
    requirePermission('manage_projects'),
    zValidator(
      'json',
      z.object({
        repo_url: z.string().url(),
        branch: z.string().optional(),
      }),
    ),
    async (c) => {
      const db = c.get('db');
      const { repo_url, branch } = c.req.valid('json');

      const token = await resolveGithubToken(db, repo_url);

      const outcome = await runDetect('detect-services', () =>
        detectProjectServices(repo_url, branch, token),
      );
      if (!outcome.ok) {
        return c.json(
          {
            success: false,
            error: { code: outcome.failure.code, message: outcome.failure.message },
          },
          422,
        );
      }
      return c.json({ success: true, data: { services: outcome.value } });
    },
  );

  // GET /branches?repo_url=<url> — Default branch + branch list for the
  // wizard's branch picker. Placed before /:id so "branches" is never read as
  // a project id.
  app.get('/branches', requirePermission('view'), async (c) => {
    const db = c.get('db');
    const repoUrl = c.req.query('repo_url');
    if (!repoUrl) {
      return c.json(
        {
          success: false,
          error: { code: 'BAD_REQUEST', message: 'repo_url query parameter is required' },
        },
        400,
      );
    }

    try {
      validateRepoUrl(repoUrl);
    } catch (err) {
      return c.json(
        {
          success: false,
          error: {
            code: 'BAD_REQUEST',
            message: err instanceof Error ? err.message : 'Invalid repository URL',
          },
        },
        400,
      );
    }

    const token = await resolveGithubToken(db, repoUrl);

    try {
      const result = await getBranches(repoUrl, token);
      return c.json({ success: true, data: result });
    } catch (err) {
      // F-11: an upstream GitHub auth failure is not a bad request — reported
      // as a 400 with a raw English message it reached the panel as the
      // generic "нет связи с сервером". Same 502/GITHUB_AUTH envelope
      // GET /:id/commits uses, so the UI can name the real problem.
      if (err instanceof GitHubAuthError) {
        return c.json(
          { success: false, error: { code: 'GITHUB_AUTH', message: GITHUB_AUTH_MESSAGE } },
          502,
        );
      }
      if (err instanceof GithubApiError) {
        const status = err.status === 404 ? 404 : 400;
        return c.json(
          {
            success: false,
            error: { code: status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message },
          },
          status,
        );
      }
      return c.json(
        {
          success: false,
          error: {
            code: 'BAD_REQUEST',
            message: err instanceof Error ? err.message : 'Не удалось получить список веток',
          },
        },
        400,
      );
    }
  });

  // GET /:id — Get single project
  //
  // `envStale` is computed here, not on the LIST route (GET /): it needs a
  // per-project deployments query (env-stale.ts), and the list route already
  // renders every project's card without it — adding it there would be an
  // N+1 query for a value only the single-project Env page and header use.
  /**
   * GET /:id/github-app-coverage — покрывает ли установленный GitHub App
   * репозиторий ИМЕННО ЭТОГО проекта.
   *
   * Отдельным ленивым маршрутом, а не полем в `GET /:id`, по двум причинам.
   * Во-первых, ответ требует похода в GitHub (список репозиториев установки,
   * кэш в `github-app-service.ts` держит его минуту) — а деталь проекта
   * синхронна и открывается на каждый чих; привязать её к доступности GitHub
   * значило бы, что при его недоступности страница проекта не открывается
   * вовсе. Во-вторых, ответ нужен ровно одной карточке (автодеплой), и ей
   * незачем платить за него на других вкладках.
   *
   * Отвечает МЯГКО: `covers: null` — «выяснить не удалось» (App не настроен,
   * GitHub недоступен, ключ отозван). Это не ошибка: UI обязан различать «App
   * точно не покрывает» и «мы не знаем», иначе он соврёт владельцу про
   * автодеплой — тот же класс ловушки, что QA F-1.
   */
  app.get('/:id/github-app-coverage', requirePermission('view'), async (c) => {
    const db = c.get('db');
    const project = getProject(db, c.req.param('id'));
    if (!project)
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );

    const app_ = getGithubApp(db);
    if (!app_ || app_.installationId === null) {
      return c.json({ success: true, data: { covers: false, reason: 'no-app' as const } });
    }

    try {
      const covers = await repoAccessibleToInstallation(db, project.repoUrl);
      return c.json({ success: true, data: { covers, reason: null } });
    } catch {
      // Ни текста ошибки, ни кода наружу: карточка показывает «не удалось
      // проверить», а подробности уже легли в серверный лог внутри сервиса.
      return c.json({ success: true, data: { covers: null, reason: 'unavailable' as const } });
    }
  });

  app.get('/:id', requirePermission('view'), (c) => {
    const db = c.get('db');
    const project = getProject(db, c.req.param('id'));
    if (!project)
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );
    const envStale = envChangedSinceLastSuccess(db, project.id, project.envUpdatedAt);
    return c.json({ success: true, data: { ...project, envStale } });
  });

  /**
   * GET /:id/favicon — скачанная иконка сайта (services/favicon-service.ts).
   * 404 — иконки нет; фронт в этом случае рисует буквенную монограмму.
   *
   * Заголовки не косметика. Иконка — чужие байты с чужого сайта, а отдаём мы
   * их со СВОЕГО origin, где живёт сессия владельца. `nosniff` не даёт
   * браузеру передумать насчёт типа, а `default-src 'none'; sandbox`
   * обезвреживает SVG: формат разрешён (наши же astro-сайты им пользуются),
   * но скрипт внутри него выполниться не сможет.
   */
  app.get('/:id/favicon', (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    if (!getProject(db, projectId)) return c.body(null, 404);

    const row = readProjectFavicon(db, projectId);
    if (!row) return c.body(null, 404);

    const etag = `"${row.etag}"`;
    const headers = {
      'Content-Type': row.contentType,
      ETag: etag,
      // private: иконка отдаётся под сессией владельца, промежуточным кэшам
      // её хранить незачем. Ревалидация по ETag — иконка меняется редко,
      // но менять её мы должны уметь сразу после деплоя.
      'Cache-Control': 'private, max-age=60, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    };

    if (c.req.header('if-none-match') === etag) return c.body(null, 304, headers);

    // Node-Buffer из SQLite → Uint8Array: Hono типизирует тело именно так.
    // Копия, а не view — иконка весит десятки килобайт, цена нулевая.
    return c.body(Uint8Array.from(row.bytes), 200, headers);
  });

  /**
   * GET /:id/screenshot — снятое превью главной страницы
   * (services/screenshot-service.ts). 404 — кадра ещё нет; карточка
   * «Продакшн» в этом случае рисует прежнюю фирменную заглушку.
   *
   * Заголовки те же, что у иконки, и по той же причине: это PNG, отрисованный
   * из ЧУЖОЙ страницы, а отдаём мы его со своего origin, где живёт сессия
   * владельца. `nosniff` не даёт браузеру передумать насчёт типа, а
   * `default-src 'none'; sandbox` обезвреживает содержимое, даже если в БД
   * когда-нибудь окажется не PNG.
   *
   * Гейт `view` — в отличие от соседней иконки, у которой его исторически нет
   * (инвариант 11 карты безопасности: право проверяется на РОУТЕ). Цена
   * нулевая — `view` есть у всех трёх ролей.
   *
   * Необязательный `?v=<capturedAt>` сервер ИГНОРИРУЕТ намеренно — он нужен
   * только затем, чтобы после новой съёмки браузер панели не показал кадр из
   * своего кэша. Отвечать на него чем-то осмысленным нельзя: значение приходит
   * от клиента, а кадр в БД ровно один.
   */
  app.get('/:id/screenshot', requirePermission('view'), (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    if (!getProject(db, projectId)) return c.body(null, 404);

    const row = readProjectScreenshot(db, projectId);
    if (!row) return c.body(null, 404);

    const etag = `"${row.etag}"`;
    const headers = {
      'Content-Type': row.contentType,
      ETag: etag,
      'Cache-Control': 'private, max-age=60, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      // Размер кадра нужен карточке, чтобы не растянуть старое превью под
      // новую рамку (см. колонки width/height в схеме) — а узнать его из
      // самих байтов фронт может только после загрузки.
      'X-Screenshot-Width': String(row.width),
      'X-Screenshot-Height': String(row.height),
    };

    if (c.req.header('if-none-match') === etag) return c.body(null, 304, headers);
    return c.body(Uint8Array.from(row.bytes), 200, headers);
  });

  /**
   * GET /:id/screenshot/status — всё про превью, КРОМЕ байтов.
   *
   * Третий маршрут нужен потому, что байты грузит сам `<img>`, а он не отдаёт
   * тело в JS: ни `capturedAt`, ни причину провала через байтовый маршрут не
   * получить. И `404` там одинаков для «кадра ещё не снимали» и «снимать
   * нечем» — а владельцу это два совершенно разных сообщения.
   *
   * `supported` — свойство ХОСТА ПАНЕЛИ, а не строки БД: браузера в таблице
   * нет и быть не может.
   */
  app.get('/:id/screenshot/status', requirePermission('view'), (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    if (!getProject(db, projectId))
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );
    return c.json({ success: true, data: screenshotStatus(db, projectId) });
  });

  /**
   * POST /:id/screenshot — снять превью заново. Отвечает ТЕМ ЖЕ объектом
   * состояния, что и `/status`, чтобы у панели был один путь разбора ответа.
   *
   * Право `manage_projects`, а не `deploy`: съёмка запускает на хосте панели
   * браузер, исполняющий чужой JavaScript рядом с ключами от всех клиентских
   * серверов (см. шапку screenshot-service.ts). Из двух правдоподобных прав
   * берём строгое — это ровно тот выбор, который инвариант 11 требует делать
   * явно и в диффе.
   *
   * Ответ СИНХРОННЫЙ, хотя съёмка идёт до `SCREENSHOT_TIMEOUT_MS`. Так сделано
   * ради честности отказа: у схемы `bytes` NOT NULL, поэтому ПЕРВЫЙ в жизни
   * проекта провал записать в `failed_at` физически некуда, и уйди мы в фон —
   * владелец получил бы 202 и вечную тишину. Потолок держат две вещи: сам
   * таймаут съёмки и одиночный слот, не дающий развести на панели десять
   * браузеров.
   *
   * Провал — это 200 с заполненным `failure`, а не 5xx: «сайт не открылся» и
   * «браузера нет» описывают СОСТОЯНИЕ превью, ради которого панель и пришла.
   * Ровно одно исключение — занятый слот (429): там съёмка не состоялась
   * вовсе, и отдать прежнее состояние значило бы соврать, что кнопка сработала.
   */
  app.post('/:id/screenshot', requirePermission('manage_projects'), async (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    if (!getProject(db, projectId))
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );

    const result = await captureProjectScreenshot(db, projectId);

    if (!result.ok && result.code === 'busy') {
      return c.json(
        { success: false, error: { code: 'SCREENSHOT_BUSY', message: result.message } },
        429,
      );
    }

    const state = screenshotStatus(db, projectId);
    // Первый в жизни проекта провал в БД не лёг (строки без кадра не бывает),
    // поэтому подставляем его в ответ сами: иначе панель показала бы пустое
    // состояние там, где съёмка только что явно не удалась.
    if (!result.ok && !result.persisted) {
      state.failedAt = new Date().toISOString();
      state.failure = result.message;
    }
    return c.json({ success: true, data: state });
  });

  // PUT /:id — Update project
  app.put(
    '/:id',
    requirePermission('manage_projects'),
    zValidator('json', updateProjectSchema),
    (c) => {
      const db = c.get('db');
      const data = c.req.valid('json');
      // Снимок ДО правки: событие журнала описывает переход, а после апдейта
      // прежнего значения уже не спросить.
      const before = getProject(db, c.req.param('id'));
      const updated = updateProject(db, c.req.param('id'), data);
      if (!updated)
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
          404,
        );

      // Автодеплой — та же дверь, что секрет вебхука и GitHub App: пуш проводит
      // код на клиентский сервер без входа в панель. Её открытие и закрытие
      // обязано оставлять след (audit-service.ts, AUDIT_EVENTS.autoDeploy*);
      // остальные поля проекта — нет, лента не про переименования. Ветка
      // считается частью того же факта: она решает, ЧЕЙ пуш деплоит.
      const armedBefore = before
        ? `${before.autoDeploy ? 'on' : 'off'}:${before.autoDeployBranch || before.branch}`
        : null;
      const armedAfter = `${updated.autoDeploy ? 'on' : 'off'}:${updated.autoDeployBranch || updated.branch}`;
      if (before && armedBefore !== armedAfter) {
        const me = requireUser(c);
        recordAudit(db, {
          event: updated.autoDeploy
            ? AUDIT_EVENTS.autoDeployEnabled
            : AUDIT_EVENTS.autoDeployDisabled,
          userId: me.id,
          username: me.username,
          ip: getClientIp(c),
          details: {
            projectId: updated.id,
            project: updated.name,
            branch: updated.autoDeployBranch || updated.branch,
          },
        });
      }

      return c.json({ success: true, data: updated });
    },
  );

  // DELETE /:id — Delete project
  app.delete('/:id', requirePermission('manage_projects'), async (c) => {
    const db = c.get('db');
    const id = c.req.param('id');
    // Read the name BEFORE the row goes: the audit entry must say what was
    // deleted, and after the delete there is nothing left to ask.
    const doomed = getProject(db, id);
    let deleted: boolean;
    try {
      deleted = await deleteProject(db, id, makePrivateKeyResolver(db));
    } catch (err) {
      // A project that still owns a managed database is refused, not
      // cascaded (task П6, финальное ревью F1): the row would vanish with the
      // FK while `fdb_<slug>` stayed on the server forever — unbacked-up,
      // invisible, and ready to be adopted by the next project with the same
      // name. The destructive path stays where its password re-auth is:
      // DELETE /:id/database.
      if (err instanceof ProjectHasDatabaseError) {
        return c.json({ success: false, error: { code: err.code, message: err.message } }, 409);
      }
      throw err;
    }
    if (!deleted)
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );
    const me = requireUser(c);
    recordAudit(db, {
      event: AUDIT_EVENTS.projectDeleted,
      userId: me.id,
      username: me.username,
      ip: getClientIp(c),
      details: { projectId: id, project: doomed?.name ?? null },
    });
    return c.json({ success: true, data: { deleted: true } });
  });

  // --- Service endpoints (D-P3-1) — thin wrappers over service-service.ts,
  // which owns the CRUD/validation rules (name regex, ≤10 per project,
  // dup-name, name/runtime/role immutability, last-service-can't-delete).

  const notFound = (message: string) =>
    ({ success: false, error: { code: 'NOT_FOUND', message } }) as const;

  /**
   * A service `domain` must be unique across the whole platform AND must not
   * shadow a reserved system host (review I-2). Returns a human-readable reason
   * when the domain is taken/reserved, or null when it is free.
   *
   * Delegates to the address registry (services/address-registry.ts) — the one
   * place that knows every kind of address this platform answers on. It used to
   * check panel + portal + services + projects.domain + domains here, and miss
   * the derived platform addresses entirely, which is exactly the hole QA F-37
   * fell into on the domain side.
   */
  function serviceDomainConflict(
    db: DbClient,
    domain: string,
    projectId: string,
    excludeServiceId?: string,
  ): string | null {
    return addressOwner(db, domain, { forProjectId: projectId, excludeServiceId }).reason;
  }

  // GET /:id/services — list
  app.get('/:id/services', requirePermission('view'), (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    if (!getProject(db, projectId)) return c.json(notFound('Project not found'), 404);

    const rows = listServices(db, projectId).map(toServiceDto);
    return c.json({ success: true, data: rows });
  });

  // POST /:id/services — create
  app.post(
    '/:id/services',
    requirePermission('manage_projects'),
    zValidator('json', createServiceSchema),
    (c) => {
      const db = c.get('db');
      const projectId = c.req.param('id');
      if (!getProject(db, projectId)) return c.json(notFound('Project not found'), 404);

      const data = c.req.valid('json');
      // Domain uniqueness + reserved-host guard (I-2): the schema already proved
      // the format is a routable FQDN; this rejects a collision/reserved host.
      if (data.domain) {
        const conflict = serviceDomainConflict(db, data.domain, projectId);
        if (conflict) {
          return c.json({ success: false, error: { code: 'CONFLICT', message: conflict } }, 409);
        }
      }
      let created;
      try {
        created = createService(db, { projectId, ...data });
      } catch (err) {
        if (err instanceof Error) {
          const status = /already exists/.test(err.message) ? 409 : 400;
          return c.json(
            {
              success: false,
              error: { code: status === 409 ? 'CONFLICT' : 'BAD_REQUEST', message: err.message },
            },
            status,
          );
        }
        throw err;
      }
      return c.json({ success: true, data: toServiceDto(created) }, 201);
    },
  );

  // PUT /:id/services/order — переставить сервисы проекта (§9.6).
  //
  // Порядок решает, кто primary, то есть кому достаётся платформенный адрес
  // `<проект>.<платформа>` и домены проекта (инвариант 19 карты pipeline.md).
  // До этой правки колонку `sort_order` писал только деплой из `services[]`
  // файла, и у проекта БЕЗ файла (поток мастера) сменить главный сервис было
  // нечем вовсе.
  //
  // Файл остаётся авторитетным: репозиторий с `services[]` перенумерует строки
  // на следующем деплое. Панель обязана сказать это рядом с кнопкой.
  app.put(
    '/:id/services/order',
    requirePermission('manage_projects'),
    zValidator('json', reorderServicesSchema),
    async (c) => {
      const db = c.get('db');
      const projectId = c.req.param('id');
      const project = getProject(db, projectId);
      if (!project) return c.json(notFound('Project not found'), 404);

      let rows;
      try {
        rows = reorderServices(db, projectId, c.req.valid('json').serviceIds);
      } catch (err) {
        return c.json(
          {
            success: false,
            error: {
              code: 'BAD_REQUEST',
              message: err instanceof Error ? err.message : 'Cannot reorder services',
            },
          },
          400,
        );
      }

      // Инвариант 1 карты caddy-domains.md: множество адресов изменилось —
      // конфиг обязан быть применён целиком. Не роняем ответ на отказе связи:
      // строки уже переставлены, и следующее применение (деплой, привязка
      // домена) исправит хост само — но в лог это обязано попасть.
      try {
        await applyServerCaddyConfig(db, project.serverId, makePrivateKeyResolver(db));
      } catch (err) {
        console.error('services/order: applyServerCaddyConfig failed (non-fatal):', err);
      }

      return c.json({ success: true, data: rows.map(toServiceDto) });
    },
  );

  /** Loads a service and 404s unless it belongs to `projectId`. */
  function loadScopedService(db: DbClient, projectId: string, serviceId: string) {
    const service = db.select().from(services).where(eq(services.id, serviceId)).get();
    if (!service || service.projectId !== projectId) return null;
    return service;
  }

  // PATCH /:id/services/:serviceId — update patchable fields
  app.patch(
    '/:id/services/:serviceId',
    requirePermission('manage_projects'),
    zValidator('json', updateServiceSchema),
    (c) => {
      const db = c.get('db');
      const projectId = c.req.param('id');
      const serviceId = c.req.param('serviceId');
      if (!getProject(db, projectId)) return c.json(notFound('Project not found'), 404);
      if (!loadScopedService(db, projectId, serviceId)) {
        return c.json(notFound('Service not found'), 404);
      }

      const data = c.req.valid('json');
      // Same uniqueness + reserved-host guard as create (I-2); exclude THIS
      // service so re-saving its own unchanged domain isn't a self-collision.
      if (data.domain) {
        const conflict = serviceDomainConflict(db, data.domain, projectId, serviceId);
        if (conflict) {
          return c.json({ success: false, error: { code: 'CONFLICT', message: conflict } }, 409);
        }
      }
      let updated;
      try {
        updated = updateService(db, serviceId, data);
      } catch (err) {
        return c.json(
          {
            success: false,
            error: {
              code: 'BAD_REQUEST',
              message: err instanceof Error ? err.message : 'Invalid update',
            },
          },
          400,
        );
      }
      if (!updated) return c.json(notFound('Service not found'), 404);
      return c.json({ success: true, data: toServiceDto(updated) });
    },
  );

  // DELETE /:id/services/:serviceId
  app.delete('/:id/services/:serviceId', requirePermission('manage_projects'), async (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    const serviceId = c.req.param('serviceId');
    if (!getProject(db, projectId)) return c.json(notFound('Project not found'), 404);
    if (!loadScopedService(db, projectId, serviceId)) {
      return c.json(notFound('Service not found'), 404);
    }

    try {
      const deleted = await deleteService(db, serviceId, makePrivateKeyResolver(db));
      if (!deleted) return c.json(notFound('Service not found'), 404);
    } catch (err) {
      return c.json(
        {
          success: false,
          error: {
            code: 'BAD_REQUEST',
            message: err instanceof Error ? err.message : 'Cannot delete service',
          },
        },
        400,
      );
    }
    return c.json({ success: true, data: { deleted: true } });
  });

  // GET /:id/services/:serviceId/unit-status — live systemd snapshot for the
  // service detail page's "Процесс" panel (Task 4.2): state/uptime/restarts/
  // memory, polled from the UI. Static services and guest servers have no
  // unit to query — that is an explicit `{ unit: null, reason }` 200, not an
  // error, so the UI can show "unavailable" without a failed request. A
  // connection/executor failure on an owner server IS an error — 502 with a
  // readable message, never a stack trace.
  app.get('/:id/services/:serviceId/unit-status', requirePermission('view'), async (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    const serviceId = c.req.param('serviceId');
    if (!getProject(db, projectId)) return c.json(notFound('Project not found'), 404);
    const service = loadScopedService(db, projectId, serviceId);
    if (!service) return c.json(notFound('Service not found'), 404);

    try {
      const result = await getServiceUnitStatus(db, service, makePrivateKeyResolver(db));
      return c.json({ success: true, data: result });
    } catch (err) {
      return c.json(
        {
          success: false,
          error: {
            code: 'UNIT_STATUS_ERROR',
            message: err instanceof Error ? err.message : 'Не удалось получить статус процесса',
          },
        },
        502,
      );
    }
  });

  // POST /:id/portal-key — issue (or rotate) the client-portal API key.
  // Returned in PLAINTEXT once — only the SHA-256 hash is ever stored.
  app.post('/:id/portal-key', requirePermission('manage_projects'), (c) => {
    const db = c.get('db');
    const key = setPortalApiKey(db, c.req.param('id'));
    if (!key)
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );
    return c.json({ success: true, data: { apiKey: key } });
  });

  // DELETE /:id/portal-key — revoke client-portal access for this project.
  // Final review I2: nulling the key hash alone left the portal client row
  // (login!) alive — the client could still sign into the CMS editor even
  // though its project could no longer redeploy through the key. Full revoke
  // now also deletes the matching portal client first, mirroring the
  // warning-not-fail pattern from routes/cms.ts DELETE /clients/:id: a portal
  // that's disabled (`CMS_NOT_ENABLED`) or unreachable must never block the
  // key revocation — it only adds a `warning` telling the owner to finish the
  // job from the CMS tab later.
  const PORTAL_CLIENT_NOT_REMOVED_WARNING =
    'портал недоступен — логин клиента не удалён, удалите из вкладки CMS позже';

  app.delete('/:id/portal-key', requirePermission('manage_projects'), async (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');

    const project = getProject(db, projectId);
    if (!project)
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );

    let warning: string | undefined;
    try {
      const listRes = await portalAdminFetch(db, '/admin/clients');
      if (!listRes.ok) {
        warning = PORTAL_CLIENT_NOT_REMOVED_WARNING;
      } else {
        const listBody = (await listRes.json()) as {
          data: { id: string; frostdeployProjectId: string }[];
        };
        const client = listBody.data.find((item) => item.frostdeployProjectId === projectId);
        if (client) {
          const delRes = await portalAdminFetch(db, `/admin/clients/${client.id}`, {
            method: 'DELETE',
          });
          if (!delRes.ok) warning = PORTAL_CLIENT_NOT_REMOVED_WARNING;
        }
      }
    } catch {
      // Portal never enabled (CMS_NOT_ENABLED) or unreachable — the key
      // revocation below must still proceed.
      warning = PORTAL_CLIENT_NOT_REMOVED_WARNING;
    }

    const revoked = revokePortalApiKey(db, projectId);
    if (!revoked)
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );

    // CMS-F3: доступ отозван → frame-ancestors снимается, сайт возвращается
    // к X-Frame-Options: DENY. Best-effort, симметрично grant-access.
    try {
      await applyServerCaddyConfig(db, project.serverId, makePrivateKeyResolver(db));
    } catch (err) {
      console.error('portal-key revoke: applyServerCaddyConfig failed (non-fatal):', err);
    }

    return c.json({
      success: true,
      data: warning ? { revoked: true, warning } : { revoked: true },
    });
  });

  // POST /:id/webhook-secret — issue (or rotate) the git-push webhook secret
  // (task П1). Returned in PLAINTEXT once — only the encrypted value is ever
  // stored (server/src/lib/crypto.ts), and rotating it immediately
  // invalidates any deliveries signed with the previous secret.
  app.post('/:id/webhook-secret', requirePermission('manage_projects'), (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    // Read before the write: after it, "did this project already have one" is
    // unanswerable.
    const existingSecret = db
      .select({ webhookSecret: projects.webhookSecret })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get()?.webhookSecret;
    const secret = setWebhookSecret(db, projectId);
    if (secret === null)
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );
    // F3: this secret is a key that deploys code to a client server without a
    // panel session. The SECRET is never in the entry — only the fact and who.
    // `rotated` distinguishes "a webhook was set up" from "somebody replaced a
    // working one", which is the shape a compromise takes.
    const me = requireUser(c);
    recordAudit(db, {
      event: AUDIT_EVENTS.webhookSecretIssued,
      userId: me.id,
      username: me.username,
      ip: getClientIp(c),
      details: { projectId, rotated: Boolean(existingSecret) },
    });
    return c.json({ success: true, data: { secret } });
  });

  // DELETE /:id/webhook-secret — revoke: subsequent deliveries 401 (no secret
  // to verify against) regardless of the autoDeploy toggle.
  app.delete('/:id/webhook-secret', requirePermission('manage_projects'), (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    const revoked = revokeWebhookSecret(db, projectId);
    if (!revoked)
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );
    const me = requireUser(c);
    recordAudit(db, {
      event: AUDIT_EVENTS.webhookSecretRevoked,
      userId: me.id,
      username: me.username,
      ip: getClientIp(c),
      details: { projectId },
    });
    return c.json({ success: true, data: { revoked: true } });
  });

  // POST /:id/grant-access — one-click client provisioning: issues the
  // project's portal-key, generates a password, and creates the client account
  // on the CMS portal's loopback admin API so the owner never has to touch the
  // portal directly.
  /**
   * `githubPat` НЕобязателен (CMS-F31): у панели уже есть свой токен, с
   * отслеживаемым сроком годности, и требовать вставить второй руками —
   * лишний шаг, на котором живой прогон 2026-09-07 и споткнулся.
   *
   * Почему именно PAT, а не `resolveGithubToken`: порталу нужен ДОЛГОЖИВУЩИЙ
   * креденшл — он коммитит контент клиента в репозиторий месяцами.
   * Installation-токен App живёт около часа, и подставить его сюда значило бы
   * сломать публикацию у каждого клиента через час после выдачи.
   */
  const grantAccessSchema = z.object({
    email: z.string().email(),
    githubPat: z.string().optional(),
  });

  app.post(
    '/:id/grant-access',
    requirePermission('manage_projects'),
    zValidator('json', grantAccessSchema),
    async (c) => {
      const db = c.get('db');
      const projectId = c.req.param('id');
      const { email, githubPat } = c.req.valid('json');

      const project = getProject(db, projectId);
      if (!project)
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
          404,
        );

      let owner: string, repo: string;
      try {
        ({ owner, repo } = parseGitHubUrl(project.repoUrl));
      } catch (err) {
        return c.json(
          {
            success: false,
            error: {
              code: 'BAD_REQUEST',
              message: err instanceof Error ? err.message : 'Invalid repository URL',
            },
          },
          400,
        );
      }

      /**
       * Токен: явный из формы, иначе — сохранённый в настройках панели.
       * И в обоих случаях он ПРОВЕРЯЕТСЯ до создания клиента.
       *
       * Живой прогон 2026-09-07: панель приняла протухший PAT молча. Клиент
       * завёлся, вход работал, а редактор встретил владельца сайта фразой «Не
       * удалось загрузить коллекции — попробуйте позже» и парой `502`; в
       * журнале портала — `GitHub API error … 401 Unauthorized`. Хуже всего
       * здесь слово «позже»: оно обещает, что само пройдёт, а не пройдёт
       * никогда. Одна проверка ДО записи превращает молчаливую поломку у
       * клиента в понятный отказ у того, кто её может исправить.
       */
      const effectivePat = (githubPat ?? '').trim() || getGithubPat(db) || '';
      if (!effectivePat) {
        return c.json(
          {
            success: false,
            error: {
              code: 'BAD_REQUEST',
              message:
                'Нет токена GitHub: вставьте его в это поле или сохраните в «Настройки → Платформа». ' +
                'Портал коммитит правки клиента в репозиторий и без токена работать не сможет.',
            },
          },
          400,
        );
      }
      const patCheck = await repoReadableWith(project.repoUrl, effectivePat);
      if (!patCheck.ok) {
        return c.json(
          {
            success: false,
            error: {
              code: 'GITHUB_AUTH',
              message:
                `Токен GitHub не подошёл к репозиторию проекта: ${patCheck.reason}. ` +
                'Доступ не выдан — иначе клиент увидел бы пустой редактор с обещанием «попробуйте позже».',
            },
          },
          400,
        );
      }

      const address = platformAddress(db, project.name, project.serverId);
      if (!address)
        return c.json(
          {
            success: false,
            error: {
              code: 'BAD_REQUEST',
              message: 'У проекта нет адреса — сначала задайте домен платформы',
            },
          },
          400,
        );
      const siteUrl = `https://${address}`;

      // Wave 2 guard: a project has ONE portal_api_key — a second client would
      // rotate it and silently break the first client's publish (live-hit 24.07).
      try {
        const listRes = await portalAdminFetch(db, '/admin/clients');
        if (!listRes.ok) {
          return c.json(
            {
              success: false,
              error: {
                code: 'PORTAL_ERROR',
                message: 'Не удалось проверить существующих клиентов — повторите позже',
              },
            },
            502,
          );
        }
        const list = (await listRes.json().catch(() => null)) as {
          data: Array<{ frostdeployProjectId: string }>;
        } | null;
        if (!list || !Array.isArray(list.data)) {
          return c.json(
            {
              success: false,
              error: {
                code: 'PORTAL_ERROR',
                message: 'Не удалось проверить существующих клиентов — повторите позже',
              },
            },
            502,
          );
        }
        if (list.data.some((cl) => cl.frostdeployProjectId === projectId)) {
          return c.json(
            {
              success: false,
              error: {
                code: 'CLIENT_EXISTS',
                message: 'У проекта уже есть клиент — сначала отзовите текущий доступ',
              },
            },
            409,
          );
        }
      } catch (err) {
        const down = cmsDownErrorBody(err);
        if (down) return c.json({ success: false, error: down }, 409);
        throw err;
      }

      // Generated (not persisted) here — the portal must ack 201 before this
      // rotates the stored hash. Persisting first and having the portal call
      // fail afterwards (409 duplicate email, CMS_NOT_ENABLED, network error,
      // 502) would invalidate whatever key an already-provisioned client is
      // using for its redeploys, without ever having delivered the new one.
      const frostdeployApiKey = generateApiKey();
      // 12 random bytes -> 16 base64url chars (~96 bits). Was 9 bytes = exactly 12
      // chars, sitting on the portal's >=12 minimum with zero margin.
      const password = randomBytes(12).toString('base64url');

      // CMS-F1 (Les-Mubles): монорепо-проект держит сайт в подкаталоге —
      // content.schema.json и все пути контрактов считаются от rootDir
      // WEB-сервиса, не от корня репозитория. Без этого портал ловил 404 на
      // схеме первым же экраном.
      //
      // «Тот самый web-сервис» здесь — НАМЕРЕННО PRIMARY, то есть тот, кто
      // получает платформенный адрес проекта (`pickPrimaryOf`, инвариант 19
      // карты docs/map/pipeline.md): редактор правит контент сайта, который
      // открывается по адресу проекта, а не какого-то другого. Раньше тут
      // стоял собственный `find(role === 'web')` над списком в порядке
      // СОЗДАНИЯ строк, с комментарием «тот же порядок, что у деплой-
      // пайплайна» — пока порядок создания совпадал с файловым, ответ был тот
      // же. После починки primary (2026-09-01) `listServices` отдаёт файловый
      // порядок, и выбор здесь приходит в соответствие с намерением, а не
      // меняется втихую: у CMS-проекта web-сервис по-прежнему обычно один.
      //
      // Фильтр ДО вызова — не украшение: у проекта из одних воркеров
      // `pickPrimaryOf` вернёт воркера (его фолбэк «зеркалить хоть что-то»
      // нужен для projects.kind/port), а у воркера нет контента, который
      // правит CMS. На отфильтрованном списке `pickPrimaryOf` даёт ровно
      // первый web/static — его `find` совпадает с `list[0]`, — а на пустом
      // возвращает undefined, и мы падаем на project.rootDir, как и до правки:
      // legacy-проекты без services-строк. null — сайт в корне, ключ не
      // отправляем вовсе (старый портал его не знает).
      const routableServices = listServices(db, projectId).filter(
        (s) => s.runtime === 'static' || s.role === 'web',
      );
      const contentRoot = pickPrimaryOf(routableServices)?.rootDir ?? project.rootDir ?? null;

      let res: Response;
      try {
        res = await portalAdminFetch(db, '/admin/clients', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email,
            password,
            frostdeployApiKey,
            githubPat: effectivePat,
            repoOwner: owner,
            repoName: repo,
            branch: project.branch,
            ...(contentRoot ? { contentRoot } : {}),
            siteUrl,
            frostdeployBaseUrl: `http://127.0.0.1:${process.env.PORT || 9000}`,
            frostdeployProjectId: projectId,
          }),
        });
      } catch (err) {
        const down = cmsDownErrorBody(err);
        if (down) return c.json({ success: false, error: down }, 409);
        throw err;
      }

      if (!res.ok) {
        if (res.status === 409) {
          const body = (await res.json().catch(() => null)) as {
            error?: { code?: string; message?: string };
          } | null;
          return c.json(
            {
              success: false,
              error: {
                code: body?.error?.code ?? 'CONFLICT',
                message: body?.error?.message ?? 'Email already registered',
              },
            },
            409,
          );
        }
        const text = await res.text().catch(() => '');
        return c.json(
          {
            success: false,
            error: {
              code: 'PORTAL_ERROR',
              message: text || `Portal responded with ${res.status}`,
            },
          },
          502,
        );
      }

      // Only now — the portal confirmed the account exists with this exact key
      // — does the stored hash get rotated to match what was actually sent.
      setPortalApiKey(db, projectId, frostdeployApiKey);

      // CMS-F3: ключ выдан → сайту проекта разрешён iframe редактора
      // (frame-ancestors в caddy-config). Перекатываем Caddy сразу — иначе
      // заголовок сменился бы только при следующем деплое/домен-действии.
      // Best-effort: клиент уже провижнут, падать из-за Caddy нельзя.
      try {
        await applyServerCaddyConfig(db, project.serverId, makePrivateKeyResolver(db));
      } catch (err) {
        console.error('grant-access: applyServerCaddyConfig failed (non-fatal):', err);
      }

      const status = await getCmsStatus(db);
      return c.json({ success: true, data: { email, password, portalUrl: status.url } });
    },
  );

  // D-P3-2: both env routes accept an optional ?serviceId= to scope to one
  // service's own set instead of the project's shared set (unchanged when
  // omitted). A serviceId that doesn't belong to this project 404s rather
  // than silently falling back to the shared set or another project's data.
  const envQuerySchema = z.object({ serviceId: z.string().optional() });

  /** true if `serviceId` is given but doesn't belong to `projectId`. */
  function envServiceMismatch(db: DbClient, projectId: string, serviceId: string | undefined) {
    if (!serviceId) return false;
    const service = db.select().from(services).where(eq(services.id, serviceId)).get();
    return !service || service.projectId !== projectId;
  }

  // GET /:id/env — Get env variables
  app.get('/:id/env', requirePermission('view'), zValidator('query', envQuerySchema), (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    const { serviceId } = c.req.valid('query');
    if (envServiceMismatch(db, projectId, serviceId)) {
      return c.json(notFound('Service not found'), 404);
    }
    const vars = getProjectEnvVars(db, projectId, serviceId);
    return c.json({ success: true, data: vars });
  });

  // PUT /:id/env — Update env variables
  app.put(
    '/:id/env',
    requirePermission('manage_projects'),
    zValidator('query', envQuerySchema),
    zValidator('json', updateEnvVarsSchema),
    (c) => {
      const db = c.get('db');
      const projectId = c.req.param('id');
      const { serviceId } = c.req.valid('query');
      if (envServiceMismatch(db, projectId, serviceId)) {
        return c.json(notFound('Service not found'), 404);
      }
      const vars = c.req.valid('json');
      setProjectEnvVars(db, projectId, vars, serviceId);
      return c.json({ success: true, data: { updated: true } });
    },
  );

  // GET /:id/env/reveal — decrypt one saved secret on demand, for the
  // editor's eye icon. `GET /:id/env` masks secrets in bulk (never echoed
  // by default); this is the explicit, one-key-at-a-time exception. Session
  // auth (global `/api/*` gate) is the only access control — same trust
  // boundary as every other route here.
  app.get(
    '/:id/env/reveal',
    requirePermission('manage_projects'),
    zValidator('query', envQuerySchema.extend({ key: z.string().min(1) })),
    (c) => {
      const db = c.get('db');
      const projectId = c.req.param('id');
      const { serviceId, key } = c.req.valid('query');
      if (envServiceMismatch(db, projectId, serviceId)) {
        return c.json(notFound('Service not found'), 404);
      }
      const value = getDecryptedEnvVar(db, projectId, serviceId, key);
      if (value === null) return c.json(notFound('Env var not found'), 404);
      // ROADMAP §6.6: with several accounts on the panel, decrypting a stored
      // secret has to leave a trace. The KEY is recorded, never the value —
      // an audit trail that stores what it audits is a second secret store.
      const me = requireUser(c);
      recordAudit(db, {
        event: AUDIT_EVENTS.envRevealed,
        userId: me.id,
        username: me.username,
        ip: getClientIp(c),
        details: { projectId, serviceId: serviceId ?? null, envKey: key },
      });
      return c.json({ success: true, data: { value } });
    },
  );

  // GET /:id/env/preview — "Итоговое окружение": the merged shared ∪ own ∪
  // frostdeploy.json view with per-var source, for the panel to explain the
  // project-vs-service inheritance model instead of leaving it implicit.
  // Registered beside GET/PUT /:id/env — same envQuerySchema/envServiceMismatch,
  // same 404 semantics for a serviceId belonging to another project.
  app.get(
    '/:id/env/preview',
    requirePermission('view'),
    zValidator('query', envQuerySchema),
    async (c) => {
      const db = c.get('db');
      const projectId = c.req.param('id');
      const project = getProject(db, projectId);
      if (!project) return c.json(notFound('Project not found'), 404);

      const { serviceId } = c.req.valid('query');
      if (envServiceMismatch(db, projectId, serviceId)) {
        return c.json(notFound('Service not found'), 404);
      }

      // Own = the service's own rows only, never the shared∪own merge
      // getProjectEnvVars(db, id, serviceId) returns — same "which rows does
      // this service actually own" distinction EnvEditorCard makes on the
      // frontend, here via the serviceId column Task 1 added to every row
      // rather than comparing ids across two separate queries.
      const shared = getProjectEnvVars(db, projectId);
      const own = serviceId
        ? getProjectEnvVars(db, projectId, serviceId).filter((v) => v.serviceId === serviceId)
        : [];

      // Same ordering the deploy pipeline uses to pick the "primary" service
      // (deploy-pipeline.ts's identical orderBy) — needed so a legacy/
      // single-service frostdeploy.json (no `services[]`) only ever attributes
      // its top-level run.env to the one row the pipeline actually gives it to
      // (finding: fileEnvForService must mirror resolveServices exactly).
      const dbServiceRows = listServices(db, projectId);
      const targetRow = serviceId ? (dbServiceRows.find((r) => r.id === serviceId) ?? null) : null;
      const fileEnvService = targetRow
        ? { name: targetRow.name, isPrimary: targetRow.id === dbServiceRows[0]?.id }
        : null;

      const { fileEnv, available, warning, reason, multiservice } = await readFrostdeployFileEnv(
        db,
        { repoUrl: project.repoUrl, branch: project.branch },
        fileEnvService,
      );

      // §9.5: платформенный слой (`FD_SHARED_DIR`, `FD_SVC_<ИМЯ>_PORT`) —
      // самый нижний, и до этой правки превью о нём молчало. Мультисервисный
      // режим определяется так же, как в `resolveServices`: либо файл объявил
      // `services[]`, либо строк сервисов в БД больше одной.
      const platform = platformEnvPreviewVars({
        baseDir: project.baseDir,
        services: dbServiceRows,
        multiservice: multiservice || dbServiceRows.length > 1,
      });

      const vars = mergeEnvPreview({ shared, own, fileEnv, platform });
      return c.json({ success: true, data: { vars, file: { available, warning, reason } } });
    },
  );

  // GET /:id/commits — Get commits from GitHub
  app.get('/:id/commits', requirePermission('view'), async (c) => {
    const db = c.get('db');
    const project = getProject(db, c.req.param('id'));
    if (!project)
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );

    const token = await resolveGithubToken(db, project.repoUrl);

    let commits;
    try {
      commits = await getCommits(project.repoUrl, project.branch, token);
    } catch (err) {
      // An expired/revoked PAT (or any other GitHub failure) is an upstream
      // problem, not ours — surfacing it as a bare 500 sent the panel to a
      // useless "нет связи с сервером" instead of telling the admin to fix
      // their token in Settings.
      if (err instanceof GitHubAuthError) {
        // F-7: the credential is no longer necessarily the PAT — it may be the
        // GitHub App's installation token — so the message names both.
        return c.json(
          { success: false, error: { code: 'GITHUB_AUTH', message: GITHUB_AUTH_MESSAGE } },
          502,
        );
      }
      return c.json(
        {
          success: false,
          error: {
            code: 'GITHUB_ERROR',
            message: err instanceof Error ? err.message : 'Не удалось получить коммиты с GitHub',
          },
        },
        502,
      );
    }

    const result = commits.map((commit) => ({
      ...commit,
      isCurrent: commit.sha === project.currentSha,
    }));

    return c.json({ success: true, data: result });
  });

  // --- Domain management endpoints ---

  /**
   * Форма имени хоста, которую панель принимает как «свой домен». Вынесена в
   * константу, потому что теперь у таблицы `domains` ДВА входа: `PUT
   * /:id/domain` (схема ниже) и создание redirect-only домена в `PATCH
   * /:id/domain/redirect` (ROADMAP §3.4). Две копии регэкспа разъехались бы
   * молча — и один вход принимал бы то, что другой отвергает.
   */
  const DOMAIN_NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;

  const setDomainSchema = z.object({
    domain: z.string().min(1).regex(DOMAIN_NAME_RE, 'Invalid domain format'),
  });

  // PUT /:id/domain — Set domain for a project
  app.put(
    '/:id/domain',
    requirePermission('manage_projects'),
    zValidator('json', setDomainSchema),
    async (c) => {
      const db = c.get('db');
      const { domain } = c.req.valid('json');
      const projectId = c.req.param('id');

      const project = getProject(db, projectId);
      if (!project)
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
          404,
        );

      // Additive: adding a domain no longer wipes the ones already attached. A
      // project answers on its platform address plus every custom domain, the way
      // a *.vercel.app address keeps working next to a connected domain.
      //
      // Занятость проверяется по РЕЕСТРУ адресов, а не по одной таблице `domains`
      // (QA F-37). Проверка «нет такой строки в domains» пропускала всё, что
      // выводится: платформенный адрес любого проекта, адрес панели, адрес
      // портала. Привязка адреса панели снимала панель с её собственного
      // маршрута вместе с проверкой клиентского сертификата.
      const owner = addressOwner(db, domain, { forProjectId: projectId });
      if (owner.reason) {
        return c.json({ success: false, error: { code: 'CONFLICT', message: owner.reason } }, 409);
      }

      const isFirst = customDomains(db, project).length === 0;
      db.insert(domains)
        .values({ projectId, domain, isPrimary: isFirst, sslStatus: 'pending' })
        .run();
      // Review fix-wave 1, I4: a fresh domain almost always starts with a
      // cached ok:false from someone hitting «Проверить» before DNS/TLS
      // were ready — force the next GET /:id/certificates to probe again
      // rather than serve that up to ERROR_CACHE_TTL_MS.
      invalidateCertificateCache(domain);

      // projects.domain mirrors the primary custom domain: plenty of code and UI
      // still reads it, and it is what older rows carry.
      if (isFirst) {
        db.update(projects)
          .set({ domain, updatedAt: sql`(datetime('now'))` })
          .where(eq(projects.id, projectId))
          .run();
      }

      // Route it now rather than waiting for the admin to press "проверить DNS".
      // Caddy has to be listening on the name before its certificate can be
      // issued, so deferring the apply meant a domain whose DNS was already
      // correct sat dead until an unrelated action happened to re-render the
      // config. Best-effort: the domain is attached either way, and the next
      // apply reconciles.
      let routed = true;
      try {
        await applyServerCaddyConfig(db, project.serverId, makePrivateKeyResolver(db));
      } catch (err) {
        routed = false;
        console.warn(`[projects] Caddy config not applied after attaching ${domain}:`, err);
      }

      const serverIp = await serverIpFor(db, project.serverId);
      const updated = getProject(db, projectId);

      // Появился адрес, по которому можно спросить иконку. Фоном: DNS у только
      // что прикреплённого домена обычно ещё не разошёлся, поэтому первый заход
      // часто промахнётся — следующий деплой попробует снова.
      refreshProjectFaviconInBackground(db, projectId);

      return c.json({
        success: true,
        data: {
          project: updated,
          routed,
          // The records that actually have to exist for THIS name — apex gets its
          // own row plus the `www` one (nothing said a word about www before, and
          // Caddy routes it automatically, so the address simply never opened:
          // QA F-38/F-40); a subdomain gets exactly one.
          dnsRecords: { domain, serverIp, records: dnsRecordsFor(domain, serverIp) },
        },
      });
    },
  );

  // PATCH /:id/domain/redirect — point a custom domain at another address
  const redirectSchema = z.object({
    domain: z.string().min(1),
    /** null clears the redirect and the domain serves the site again. */
    redirectTo: z.string().min(1).nullable(),
    /**
     * Опущенный код — временный редирект (QA F-43), а не постоянный. Умолчание
     * стоит здесь, а не только в схеме БД, потому что PATCH пишет колонку
     * безусловно: клиент, забывший поле, раньше не смог бы даже отправить
     * запрос, а теперь получит то же умолчание, что видит в панели.
     */
    redirectStatus: z
      .number()
      .int()
      .refine(isRedirectStatus, `Код редиректа: один из ${REDIRECT_STATUS_CODES.join(', ')}`)
      .default(DEFAULT_REDIRECT_STATUS),
  });

  app.patch(
    '/:id/domain/redirect',
    requirePermission('manage_projects'),
    zValidator('json', redirectSchema),
    async (c) => {
      const db = c.get('db');
      const projectId = c.req.param('id');
      const { domain, redirectTo, redirectStatus } = c.req.valid('json');

      const project = getProject(db, projectId);
      if (!project)
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
          404,
        );

      const attached = customDomainRows(db, project);
      const source = attached.find((row) => row.domain === domain);

      /**
       * Redirect-only домен (ROADMAP §3.4, `docs/DOMAINS.md` «Next steps» п.1).
       *
       * Владелец, который держит имя ИСКЛЮЧИТЕЛЬНО ради перенаправления на
       * живой адрес проекта, раньше был обязан сперва привязать его как
       * полноценный адрес: включить обслуживание сайта на имени, которое
       * обслуживать не собирался, и — если это его первый домен — получить его
       * же в `projects.domain` как «основной домен проекта». Теперь строку
       * создаёт сам PATCH.
       *
       * Что при этом НЕ ослабляется:
       *   - цель по-прежнему обязана быть адресом ЭТОГО проекта (проверка
       *     ниже) — иначе панель становится открытым редиректором и опечатка
       *     уводит живой сайт на чужой проект;
       *   - имя источника проходит через РЕЕСТР адресов, как и `PUT
       *     /:id/domain`: это второй вход в таблицу `domains`, и путь записи,
       *     не спросивший реестр, — ровно то, от чего реестр защищает (QA
       *     F-37, карта caddy-domains.md, карта последствий);
       *   - `redirectTo: null` на непривязанном домене остаётся 404: снимать
       *     нечего, а создавать обслуживающий домен «снятием редиректа» —
       *     привязка чёрным ходом мимо `PUT /:id/domain`.
       */
      const creating = !source && redirectTo !== null;
      if (!source && !creating)
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'Домен не привязан к проекту' } },
          404,
        );

      if (creating) {
        if (!DOMAIN_NAME_RE.test(domain))
          return c.json(
            { success: false, error: { code: 'BAD_REQUEST', message: 'Invalid domain format' } },
            400,
          );
        const owner = addressOwner(db, domain, { forProjectId: projectId });
        if (owner.reason)
          return c.json(
            { success: false, error: { code: 'CONFLICT', message: owner.reason } },
            409,
          );
      }

      if (redirectTo !== null) {
        // Only ever redirect to an address this project already answers on. An
        // arbitrary target would make the panel a redirector to anywhere, and a
        // typo would silently send a live site off to a domain nobody owns.
        if (!projectAddresses(db, project).includes(redirectTo)) {
          return c.json(
            {
              success: false,
              error: { code: 'BAD_REQUEST', message: 'Цель редиректа не входит в адреса проекта' },
            },
            400,
          );
        }
        if (redirectTo === domain) {
          return c.json(
            {
              success: false,
              error: { code: 'BAD_REQUEST', message: 'Домен не может вести сам на себя' },
            },
            400,
          );
        }
        // Following the target's own redirect catches a → b → a, which would
        // otherwise leave both domains bouncing a browser between them forever.
        const target = attached.find((row) => row.domain === redirectTo);
        if (target?.redirectTo) {
          return c.json(
            {
              success: false,
              error: {
                code: 'BAD_REQUEST',
                message: `${redirectTo} сам ведёт на ${target.redirectTo} — получится кольцо`,
              },
            },
            400,
          );
        }
      }

      if (creating) {
        // `isPrimary: false` и НИ СЛОВА в `projects.domain`: зеркало там —
        // «домен, который обслуживает сайт», его читают и панель, и старые
        // строки. Имя, заведённое только ради перенаправления, обслуживающим
        // не является, даже когда оно единственная строка в `domains`.
        db.insert(domains)
          .values({ projectId, domain, isPrimary: false, sslStatus: 'pending', redirectStatus })
          .run();
        // Как и в `PUT /:id/domain`: у свежего имени в кэше почти всегда
        // лежит `ok:false` от чьей-то ранней проверки (ревью fix-wave 1, I4).
        invalidateCertificateCache(domain);
      }

      db.update(domains)
        .set({ redirectTo, redirectStatus, updatedAt: sql`(datetime('now'))` })
        .where(and(eq(domains.projectId, projectId), eq(domains.domain, domain)))
        .run();

      try {
        await applyServerCaddyConfig(db, project.serverId, makePrivateKeyResolver(db));
      } catch (err) {
        return c.json(
          {
            success: false,
            error: {
              code: 'CADDY_ERROR',
              message: `Сохранено, но конфиг не применился: ${
                err instanceof Error ? err.message : String(err)
              }`,
            },
          },
          500,
        );
      }

      return c.json({
        success: true,
        // `created` — additive: прежние поля формы не меняют (Global Constraints).
        data: { domain, redirectTo, redirectStatus, ...(creating ? { created: true } : {}) },
      });
    },
  );

  // GET /:id/addresses — every address the project answers on
  app.get('/:id/addresses', requirePermission('view'), async (c) => {
    const db = c.get('db');
    const project = getProject(db, c.req.param('id'));
    if (!project)
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );

    const platform = platformAddress(db, project.name, project.serverId);
    const serverIp = await serverIpFor(db, project.serverId).catch(() => '');

    // The platform address only resolves once the owner has added a wildcard
    // record for the platform domain. Nothing used to say so, and the address
    // simply failed to open with no explanation anywhere in the panel.
    let platformReachable: boolean | null = null;
    if (platform && serverIp) {
      platformReachable = (await verifyDns(platform, serverIp).catch(() => ({ verified: false })))
        .verified;
    }

    // Per-service addresses (D-P3-4/Task 7): the primary service answers on
    // `platform` (above) plus every custom domain; a non-primary web/static
    // service answers on its DERIVED platform subdomain
    // `<сервис>.<проект>.<домен платформы>` (ROADMAP §9.3) и/или на своём
    // `services.domain`. До §9.3 здесь был только `s.domain`, и не-primary
    // сервис без купленного домена показывался как «адреса нет», хотя
    // деплоился и слушал порт.
    const svcRows = listServices(db, project.id);
    const primaryService = svcRows.length > 0 ? pickPrimaryService(svcRows) : undefined;
    const serviceAddresses = svcRows
      .filter((s) => s.runtime === 'static' || s.role === 'web')
      .map((s) => {
        const isPrimary = !!primaryService && s.id === primaryService.id;
        const derived = isPrimary
          ? platform
          : serviceAddress(db, project.name, s.name, project.serverId);
        return {
          name: s.name,
          // Форма поля не меняется (Global Constraints): у primary это
          // по-прежнему платформенный адрес проекта, у остальных — свой домен,
          // если владелец его задал, иначе выводимый поддомен.
          address: isPrimary ? platform : (s.domain ?? derived),
          // Additive: выводимое имя отдельно — оно есть всегда, даже когда
          // домен куплен, и именно оно гарантия платформы.
          platformAddress: derived,
        };
      });

    return c.json({
      success: true,
      data: {
        platform,
        platformReachable,
        custom: customDomainRows(db, project),
        serverIp,
        all: projectAddresses(db, project),
        // Additive (Global Constraints: existing fields never change shape) —
        // one entry per web/static service, primary or not.
        services: serviceAddresses,
      },
    });
  });

  // DELETE /:id/domain — Remove domain from project
  app.delete('/:id/domain', requirePermission('manage_projects'), async (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');

    const project = getProject(db, projectId);
    if (!project)
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );
    // Which domain to drop — a project can hold several now. Without a name we
    // fall back to the primary, preserving the single-domain behaviour.
    const target = c.req.query('domain') ?? project.domain;
    if (!target)
      return c.json(
        { success: false, error: { code: 'BAD_REQUEST', message: 'Project has no domain' } },
        400,
      );

    db.delete(domains)
      .where(and(eq(domains.projectId, projectId), eq(domains.domain, target)))
      .run();
    // Review fix-wave 1, I4: the detached domain no longer belongs to this
    // project — any cached certificate result for it is now meaningless.
    invalidateCertificateCache(target);

    // A domain that pointed at the one being detached would be left redirecting
    // to a name this project no longer answers on — a live site bouncing
    // visitors to nothing. Detaching the target releases those redirects back
    // to serving the site.
    db.update(domains)
      .set({ redirectTo: null, updatedAt: sql`(datetime('now'))` })
      .where(and(eq(domains.projectId, projectId), eq(domains.redirectTo, target)))
      .run();

    // Promote another custom domain into the mirrored primary slot so the project
    // row never points at a domain that is no longer attached.
    if (project.domain === target) {
      const next = customDomains(db, { id: projectId, domain: null })[0] ?? null;
      db.update(projects)
        .set({ domain: next, updatedAt: sql`(datetime('now'))` })
        .where(eq(projects.id, projectId))
        .run();
      if (next) {
        db.update(domains)
          .set({ isPrimary: true })
          .where(and(eq(domains.projectId, projectId), eq(domains.domain, next)))
          .run();
      }
    }

    // The detached domain went on serving the site until now: the old code
    // called removeRoute(), which deleted `/id/route-<domain>` from Caddy —
    // and the rendered config carries no @id annotations, so it never removed
    // anything. Re-rendering the whole config is what actually drops the route.
    try {
      await applyServerCaddyConfig(db, project.serverId, makePrivateKeyResolver(db));
    } catch (err) {
      return c.json(
        {
          success: false,
          error: {
            code: 'CADDY_ERROR',
            message: `Домен отвязан, но конфиг не применился — он пока продолжает отвечать: ${
              err instanceof Error ? err.message : String(err)
            }`,
          },
        },
        500,
      );
    }

    // Адрес отцепили — иконка могла быть взята именно с него. Перечитываем с
    // того, что осталось; если адресов больше нет, сохранённая иконка живёт
    // дальше, пока проект жив (удалять её здесь нечестно: проект никуда не
    // делся, а монограмма вместо иконки — это шаг назад).
    refreshProjectFaviconInBackground(db, projectId);

    return c.json({ success: true, data: { removed: target } });
  });

  // GET /:id/dns-records — Get DNS records for project's domain
  app.get('/:id/dns-records', requirePermission('view'), async (c) => {
    const db = c.get('db');
    const project = getProject(db, c.req.param('id'));
    if (!project)
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );
    // `?domain=` — записи для КОНКРЕТНОГО имени. Без него, как раньше, для
    // основного домена проекта. Раньше ответ был захардкожен под апекс (`@` и
    // `www`) и для поддомена показывал две неверные строки (QA F-38).
    const target = c.req.query('domain') ?? project.domain;
    if (!target)
      return c.json(
        { success: false, error: { code: 'BAD_REQUEST', message: 'Project has no domain' } },
        400,
      );

    const serverIp = await serverIpFor(db, project.serverId);
    return c.json({
      success: true,
      data: { domain: target, serverIp, records: dnsRecordsFor(target, serverIp) },
    });
  });

  // POST /:id/dns-verify — Verify DNS for project's domain
  app.post('/:id/dns-verify', requirePermission('manage_projects'), async (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');

    const project = getProject(db, projectId);
    if (!project)
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );
    // Which name to check. A project holds several domains now, and hardcoding
    // the primary made the other ones unverifiable — the Domain tab has a
    // button per domain and every one of them checked the same name.
    const requested = c.req.query('domain');
    const attached = projectAddresses(db, project);
    if (requested && !attached.includes(requested))
      return c.json(
        {
          success: false,
          error: { code: 'BAD_REQUEST', message: 'Этот домен не привязан к проекту' },
        },
        400,
      );
    const target = requested ?? project.domain;
    if (!target)
      return c.json(
        { success: false, error: { code: 'BAD_REQUEST', message: 'Project has no domain' } },
        400,
      );

    /**
     * IP СЕРВЕРА ПРОЕКТА, а не панели (DOM-F5).
     *
     * Здесь стоял `getServerIp()` — публичный адрес хоста, на котором крутится
     * сама панель. На установке из одного сервера это одно и то же, и промах
     * был невидим. На парке — нет: домен проекта с 157 обязан указывать на
     * 157, а проверка требовала 148 и вечно отвечала «DNS ведёт не сюда».
     * Причём цепочка гасла целиком: сертификат и живой ответ по HTTPS
     * проверяются ТОЛЬКО после зелёного DNS, так что правильно настроенный
     * домен выглядел сломанным навсегда.
     *
     * Соседний `GET /:id/dns-records` двадцатью строками выше уже брал
     * `serverIpFor` — то есть панель ПЕЧАТАЛА владельцу верную запись и тут же
     * отвергала её же. Половину этой правки я сделал в PLT-F22 и вторую
     * половину, в этом же файле, пропустил.
     */
    const serverIp = await serverIpFor(db, project.serverId);

    // Три состояния вместо одного (QA F-39). Раньше здесь была только проверка
    // A-записи, а ответ назывался «DNS подтверждён» — владелец читал это как
    // «готово» и шёл на сайт, которого ещё нет: сертификат выпускается уже
    // после того, как имя начинает указывать сюда.
    const readiness = await checkDomainReadiness(target, serverIp);

    if (readiness.dns.state === 'ok') {
      db.update(domains)
        .set({ verifiedAt: sql`(datetime('now'))`, updatedAt: sql`(datetime('now'))` })
        .where(eq(domains.domain, target))
        .run();

      // Re-render the whole server's Caddy config — kind-aware (static/node)
      await applyServerCaddyConfig(db, project.serverId, makePrivateKeyResolver(db));
    }

    return c.json({
      success: true,
      data: {
        // Прежние поля не меняют формы — на них смотрит уже написанный клиент.
        verified: readiness.dns.state === 'ok',
        actualIp: readiness.dns.actualIp,
        expectedIp: serverIp,
        ...(readiness.dns.state === 'ok' ? { sslStatus: 'provisioning' } : {}),
        // Новое: то же самое, но честно и по шагам.
        readiness,
      },
    });
  });

  // GET /:id/ssl-status — Check SSL status
  //
  // Отвечает про АДРЕС проекта, а не про строку `projects.domain` (ROADMAP
  // §3.43, найдено на E-1). Раньше проект, у которого есть только
  // платформенный адрес, получал `400 «Project has no domain»` — при том что
  // сертификат у этого адреса выпущен и `GET /:id/certificates` его
  // показывает. «Нет кастомного домена» и «TLS не про что спрашивать» — разные
  // вещи, а 400 читается как поломка панели.
  //
  // Роут сознательно оставлен рядом с `/:id/certificates`, а не удалён как
  // «без потребителя»: они отвечают на РАЗНЫЕ вопросы. Здесь — «маршрутизирует
  // ли Caddy это имя прямо сейчас» (живые маршруты через admin API, owner-
  // серверы); там — «какой сертификат отдаёт сам домен» (живой TLS-хендшейк,
  // работает и для guest). Плюс это единственное место, которое обновляет
  // колонку `domains.ssl_status`, — её читает вкладка «Домен» через
  // `ui/src/lib/domain-status.ts`.
  app.get('/:id/ssl-status', requirePermission('view'), async (c) => {
    const db = c.get('db');
    const project = getProject(db, c.req.param('id'));
    if (!project)
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );

    // Свой домен важнее: это то, на что владелец смотрит, когда спрашивает про
    // TLS. Платформенный адрес — запасной ответ, а не «ничего нет».
    const platform = platformAddress(db, project.name, project.serverId);
    const target = project.domain ?? platform;
    if (!target)
      return c.json(
        {
          success: false,
          error: {
            code: 'BAD_REQUEST',
            message:
              'У проекта нет ни одного адреса: свой домен не привязан, а домен платформы не задан (или это голый IP).',
          },
        },
        400,
      );
    const scope = project.domain ? 'custom' : 'platform';

    // `verifiedAt` — состояние ПРИВЯЗКИ своего домена: пока владелец не
    // подтвердил DNS, спрашивать Caddy рано. У платформенного адреса строки в
    // `domains` нет вовсе (он выводится, а не хранится — docs/DOMAINS.md), и
    // подтверждать там нечего: маршрут появляется в конфиге сам.
    if (scope === 'custom') {
      const domainRecord = db.select().from(domains).where(eq(domains.domain, target)).get();
      if (!domainRecord?.verifiedAt) {
        return c.json({ success: true, data: { sslStatus: 'pending', domain: target, scope } });
      }
    }

    const { sslStatus } = await checkSslStatus(db, target);
    return c.json({ success: true, data: { sslStatus, domain: target, scope } });
  });

  // GET /:id/certificates — live TLS handshake per bound domain (task П5,
  // ROADMAP §3.3). Deliberately independent of ssl-status above: that reads
  // Caddy's live routes (admin API, owner-only — docs/map/caddy-domains.md
  // invariant 8), this connects to the domain itself over TLS from the
  // panel's own host, which works identically for guest domains too.
  app.get('/:id/certificates', requirePermission('view'), async (c) => {
    const db = c.get('db');
    const project = getProject(db, c.req.param('id'));
    if (!project)
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );

    const certificates = await certificatesForDomains(projectAddresses(db, project));
    return c.json({ success: true, data: { certificates } });
  });

  // GET /:id/traffic — daily access-log aggregate (task П5, ROADMAP §3.5),
  // read straight from `traffic_stats` — the SSH/log-parsing work happens
  // once a day in traffic-scheduler.ts, this route is a plain DB read.
  const trafficQuerySchema = z.object({ days: z.coerce.number().int().min(1).max(30).optional() });
  app.get(
    '/:id/traffic',
    requirePermission('view'),
    zValidator('query', trafficQuerySchema),
    (c) => {
      const db = c.get('db');
      const project = getProject(db, c.req.param('id'));
      if (!project)
        return c.json(
          { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
          404,
        );

      const { days } = c.req.valid('query');
      const stats = getProjectTrafficStats(db, project.id, days ?? 7);
      return c.json({ success: true, data: { stats } });
    },
  );

  return app;
}
