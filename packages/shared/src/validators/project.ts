import { z } from 'zod/v3';
import { safeRelPathSchema, safeOutputDirSchema, runUserSchema } from './paths.js';
import { serviceDomainSchema, serviceNameSchema } from './service.js';

/**
 * Foreign docroot for GUEST servers (doc/V2-PLAN.md §13.3). Absolute path,
 * no traversal, no shell metacharacters — the deploy path also re-validates
 * and rsync runs with -s, but reject junk as early as possible.
 * @deprecated Guest mode retired 2026-08-13 — kept for existing guest rows only.
 */
const deployTargetSchema = z
  .string()
  .max(512)
  .regex(
    /^\/(?!.*\.\.)[A-Za-z0-9._\-/]+$/,
    'Docroot must be an absolute path with no "..", spaces or special characters',
  );

/** systemd resource limits (§13.4): MemoryMax "512M", CPUQuota "50%" */
const memMaxSchema = z.string().regex(/^\d+[KMGT]?$/, 'Memory limit like 512M or 2G');
const cpuQuotaSchema = z.string().regex(/^\d+%$/, 'CPU quota like 50% or 150%');

/**
 * Names the platform reserves for its own system hosts under the platform
 * domain (see server/src/services/caddy-service.ts: `<name>.<platform_domain>`
 * is every project's guaranteed address). A project named "cms" would collide
 * with the client-CMS portal's own `cms.<platform_domain>` route, "admin"/
 * "panel" with the panel's suggested domain, "www" with the canonical
 * www→apex redirect. Case-insensitive: the name regex below already lowercases
 * by construction, but the check itself doesn't assume that.
 */
export const RESERVED_PROJECT_NAMES = new Set(['cms', 'admin', 'panel', 'www']);

/**
 * Префикс, которым платформа помечает СВОИ объекты на чужом сервере: юнит
 * `fd-<проект>`, unix-аккаунт и группа `fd-<проект>`, каталог кэша. Имя
 * проекта, которое само с него начинается, даёт `fd-fd-…` (§3.47/#12): проект
 * `fd-test-worker` получает юнит `fd-fd-test-worker`.
 *
 * **Чинится это ЗДЕСЬ, на входе, и только здесь.** Производителей префикса
 * шесть (`deriveServiceName`, два места в `resolveServices`, `createProject`,
 * `deriveUnixUser`, `scripts/fd-restore-apply`), и «не добавлять, если уже
 * начинается с fd-» в любом из них разводит правило на два: строка, заведённая
 * панелью, называлась бы иначе, чем строка, заведённая деплоем того же
 * проекта. А в `deriveUnixUser` этого нельзя вообще — его спрашивают для УЖЕ
 * ЖИВЫХ проектов на каждом деплое, и смена правила поменяла бы владельца
 * дерева под работающим сайтом. Запрет на входе убирает класс для новых
 * проектов и не меняет на диске ни байта у существующих.
 */
export const PLATFORM_NAME_PREFIX = 'fd-';

const createProjectBaseSchema = z.object({
  repoUrl: z
    .string()
    .url('Must be a valid URL')
    .regex(/github\.com/, 'Must be a GitHub repository URL'),
  branch: z.string().min(1).default('main'),
  name: z
    .string()
    .min(1, 'Project name is required')
    /**
     * 29, а не 64, — и это не косметика (DEP-F7, живой прогон 2026-09-03).
     *
     * Из имени выводится unix-аккаунт: `deriveUnixUser` в
     * `server/src/pipeline/unix-user.ts` делает `fd-<имя>` и **режет до 32**
     * (лимит useradd). На `fd-` уходит три символа, значит от имени
     * выживают ровно 29. Два разных проекта с общими первыми 29 символами
     * получали ОДИН И ТОТ ЖЕ аккаунт — проверено живьём:
     * `aaaaaaaaaaaaaaaaaaaaaaaaaaaaa-first` и `…-second` оба создались с
     * `unix_user = fd-aaaaaaaaaaaaaaaaaaaaaaaaaaaaa`.
     *
     * Цена — вся персональная изоляция сайта: два проекта работают от одной
     * учётки, то есть код одного читает `shared/` другого (env с секретами,
     * SQLite, загрузки). Плюс удаление любого из них снимает общий аккаунт и
     * ломает соседа.
     *
     * Ограничение стоит ИМЕННО ЗДЕСЬ по той же причине, что расписана выше
     * для `fd-`-префикса: `deriveUnixUser` спрашивают для УЖЕ ЖИВЫХ проектов
     * на каждом деплое, и смена правила там переименовала бы владельца дерева
     * под работающим сайтом. Имя проекта неизменяемо (в
     * `updateProjectBaseSchema` поля `name` нет вовсе), поэтому запрет на
     * входе убирает класс для новых проектов и не трогает существующие.
     */
    .max(29, 'Имя проекта — не длиннее 29 символов: из него выводится unix-аккаунт fd-<имя>')
    /**
     * Хвостовой дефис запрещён по той же причине: `deriveUnixUser`
     * заканчивается `.replace(/-+$/, '')`, поэтому `collide` и `collide-` —
     * тоже один аккаунт `fd-collide` (проверено живьём). Внутренние дефисы,
     * включая двойные, сохраняются и коллизий не дают.
     */
    .regex(
      /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/,
      'Name must be lowercase alphanumeric with hyphens, and may not end with a hyphen',
    )
    .refine((v) => !RESERVED_PROJECT_NAMES.has(v.toLowerCase()), {
      message:
        'Это имя зарезервировано платформой (cms, admin, panel, www) и не может быть использовано для проекта',
    })
    .refine((v) => !v.toLowerCase().startsWith(PLATFORM_NAME_PREFIX), {
      message:
        'Префикс «fd-» платформа занимает под свои имена (юнит systemd, unix-аккаунт, группа проекта) — иначе получится fd-fd-…',
    }),
  /**
   * Must satisfy the SAME rule as the service-level domain. Previously a bare
   * `z.string()`, which bypassed the format regex, the uniqueness check and the
   * reserved-host check that `PUT /:id/domain` and the services API enforce —
   * so a project could claim the panel's own hostname and the admin's session
   * cookie would then flow into customer-controlled code (AUDIT MED).
   * Uniqueness + reserved-host still live in the route (they need DB access).
   */
  domain: serviceDomainSchema.optional(),
  /** Target server; defaults to the local server when omitted */
  serverId: z.string().optional(),
  clientId: z.string().optional(),
  /** static | node; derived from framework when omitted */
  kind: z.enum(['static', 'node']).optional(),
  /**
   * Language/process runtime; derived from kind/framework when omitted
   * (static→static, else node). See docs/FROSTDEPLOY-JSON.md.
   */
  runtime: z.enum(['static', 'node', 'python']).optional(),
  /** web = long-running server; worker = background process, no port/domain */
  role: z.enum(['web', 'worker']).optional(),
  framework: z
    .enum([
      'astro-ssr',
      'astro-static',
      'nextjs',
      'nuxt',
      'sveltekit',
      'remix',
      'express',
      'fastify',
      'koa',
      'nestjs',
      'static',
    ])
    .optional(),
  buildCmd: z.string().optional(),
  startCmd: z.string().optional(),
  /** Lands in a Caddy `file_server` root — see validators/paths.ts (AUDIT H-3). */
  outputDir: safeOutputDirSchema.optional(),
  rootDir: safeRelPathSchema.optional(),
  extraPath: z
    .string()
    .max(512)
    .regex(/^[\w/.:-]+$/, 'Invalid PATH entry')
    .optional(),
  /** Lands in `User=` of a generated unit — root and friends are rejected. */
  runUser: runUserSchema.optional(),
  limitNofile: z.number().int().min(1024).max(1048576).optional(),
  memMax: memMaxSchema.optional(),
  cpuQuota: cpuQuotaSchema.optional(),
  /**
   * GUEST servers: where to publish the built site (the foreign docroot).
   * @deprecated Guest mode retired 2026-08-13 — kept for existing guest rows only.
   */
  deployTarget: deployTargetSchema.optional(),
  envVars: z
    .array(
      z.object({
        key: z.string().min(1),
        value: z.string(),
        isSecret: z.boolean().default(true),
        /** "Include in build" wizard checkbox — see project-service.ts createProject. */
        buildExposed: z.boolean().optional(),
      }),
    )
    .optional(),
  /**
   * When true, the project (and its 'app' service row) is created WITHOUT
   * enqueueing the first deploy (response `deployQueued: false`). Absent or
   * false keeps today's behaviour (deploy enqueued immediately). Exists for
   * the new-project wizard's multi-service step (D-P3-5/Task 6): the
   * additional services must be created via POST /:id/services BEFORE the
   * first deploy runs, so the wizard creates the project with this flag,
   * creates the services, then explicitly triggers the deploy itself.
   */
  skipInitialDeploy: z.boolean().optional(),
  /**
   * Имя строки `services`, которую `createProject` заводит для СОБСТВЕННОГО
   * сервиса проекта. По умолчанию `'app'` — исторически единственное имя.
   *
   * Существует ради дефекта A2 (живой деплой InstaSlider, 2026-09-01): когда
   * репозиторий объявляет `services[]` в `frostdeploy.json`, мастер уже знает
   * имя primary-сервиса из файла (`web`), а строка заводилась как `app`. Дальше
   * деплой не находил в БД объявленный файлом `web`, создавал ЧЕТВЁРТУЮ строку,
   * а `app` уносил в teardown — но teardown отложен до успеха деплоя (см.
   * `runTeardown` в `server/src/pipeline/deploy-pipeline.ts`), и первый же
   * неудачный деплой оставлял мёртвого двойника в БД навсегда. Он же ломал
   * порядок строк и через это уводил платформенный адрес не на тот сервис.
   *
   * Юнит (`services.serviceName`) от этого поля НЕ зависит: у собственного
   * сервиса проекта он остаётся `fd-<проект>` без суффикса (D-P2-3).
   */
  primaryServiceName: serviceNameSchema.optional(),
});

export const createProjectSchema = createProjectBaseSchema.refine(
  (data) => !(data.role === 'worker' && data.runtime === 'static'),
  {
    message:
      'A worker needs a running process — runtime "static" has no process, so role cannot be "worker" (use runtime "node" or "python")',
    path: ['role'],
  },
);

const updateProjectBaseSchema = z.object({
  branch: z.string().min(1).optional(),
  buildCmd: z.string().optional(),
  startCmd: z.string().optional(),
  // NOTE: `updateProject` strips `domain` server-side (project-service.ts) — the
  // dedicated PUT /:id/domain route owns it. Validated anyway so the shape can
  // never be the weak link if that ever changes.
  domain: serviceDomainSchema.nullable().optional(),
  outputDir: safeOutputDirSchema.optional(),
  runtime: z.enum(['static', 'node', 'python']).optional(),
  role: z.enum(['web', 'worker']).optional(),
  rootDir: safeRelPathSchema.optional().nullable(),
  extraPath: z
    .string()
    .max(512)
    .regex(/^[\w/.:-]+$/, 'Invalid PATH entry')
    .optional()
    .nullable(),
  runUser: runUserSchema.optional().nullable(),
  limitNofile: z.number().int().min(1024).max(1048576).optional().nullable(),
  memMax: memMaxSchema.optional().nullable(),
  cpuQuota: cpuQuotaSchema.optional().nullable(),
  deployTarget: deployTargetSchema.optional().nullable(),
  /** Off by default — a webhook POST is rejected unless this is true (task П1). */
  autoDeploy: z.boolean().optional(),
  /** null = fall back to the project's own `branch`. */
  autoDeployBranch: z.string().min(1).max(255).optional().nullable(),
});

/**
 * Те же кросс-полевые правила, что у `createProjectSchema` (§9.1): плоский
 * `z.object` пропускал `runtime:'static'` вместе с `role:'worker'` — комбинацию,
 * которую создание отвергает, а обновление молча записывало в строку проекта.
 * Оттуда она уезжает в `resolveDeployConfig` и дальше в юнит, которого у
 * статики не бывает.
 *
 * `role:'worker'` без `runtime` отвергается тоже, и это не педантизм: схема
 * видит ТОЛЬКО тело запроса, строку проекта — нет. Пропустить его значило бы
 * разрешить ровно ту же несовместимую пару, просто собранную из двух запросов.
 * Панель так не делает (роль проекта в UI не патчится), а скрипт обязан
 * назвать оба поля.
 */
export const updateProjectSchema = updateProjectBaseSchema.superRefine((data, ctx) => {
  if (data.role !== 'worker') return;
  if (data.runtime === 'static') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['role'],
      message:
        'A worker needs a running process — runtime "static" has no process, so role cannot be "worker" (use runtime "node" or "python")',
    });
  } else if (data.runtime === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['runtime'],
      message: 'role "worker" must be sent together with runtime "node" or "python"',
    });
  }
});

export const detectRepoSchema = z.object({
  repoUrl: z
    .string()
    .url('Must be a valid URL')
    .regex(/github\.com/, 'Must be a GitHub repository URL'),
});

export type CreateProjectInput = z.infer<typeof createProjectSchema>;
export type UpdateProjectInput = z.infer<typeof updateProjectSchema>;
export type DetectRepoInput = z.infer<typeof detectRepoSchema>;
