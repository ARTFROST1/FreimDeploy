import { z } from 'zod/v3';
import { SAFE_OUTPUT_DIR_RE } from '../validators/paths.js';

/**
 * Shared install-coherence check: reject an install value that's incoherent
 * with the runtime it would actually run under, e.g. `runtime:'node'` with
 * `install:'pip'` — previously that parsed fine and silently collapsed to
 * 'auto' at deploy time (toNodeInstallPreference), turning a config typo into
 * a quiet no-op instead of a loud failure. Shared between the legacy
 * top-level check and the per-service check (Task 4) — same rule, same
 * messages, only the "how we learn the effective runtime" differs.
 */
function checkInstallCoherence(
  install: string | undefined,
  effectiveRuntime: 'static' | 'node' | 'python' | undefined,
  ctx: z.RefinementCtx,
  path: (string | number)[],
) {
  if (!install || install === 'auto' || install === 'none') return;
  if (effectiveRuntime === undefined) return;
  const isPythonOnly = install === 'pip' || install === 'uv' || install === 'poetry';
  const isNodeOnly = install === 'npm' || install === 'pnpm' || install === 'yarn';
  if (isPythonOnly && effectiveRuntime !== 'python') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path,
      message: `install '${install}' is only valid for runtime 'python' (resolved runtime is '${effectiveRuntime}')`,
    });
  } else if (isNodeOnly && effectiveRuntime === 'python') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path,
      message: `install '${install}' is not valid for runtime 'python' (node/static only)`,
    });
  }
}

/**
 * Package manager for dependency install; auto = detect by lockfile
 * (node: package-lock/pnpm-lock/yarn.lock; python: uv.lock/poetry.lock/
 * requirements.txt). The node and python values share this one enum
 * rather than a runtime-conditional field — simpler schema, and
 * `resolveDeployConfig`'s runtime check already gates which set is
 * actually meaningful.
 */
/**
 * Текст ошибки называет ПРАВИЛО, а не список запрещённых символов. Прежний —
 * «no "..", spaces or special characters» — на значении `.` перечислял три
 * вещи, ни одной из которых в нём не было, и уводил от настоящей причины.
 * Само правило живёт в `validators/paths.ts` — там же, где его читают роуты
 * панели: одна копия на файл конфига и на API, иначе они снова разъедутся.
 */
const OUTPUT_DIR_MESSAGE =
  'relative path inside the repo: no "..", no leading "/", no spaces; use "." for the repo root';

const buildSchema = z
  .object({
    /** Shell command; '&&' and pipes allowed. null = no build step (plain HTML) */
    command: z.string().min(1).nullable().optional(),
    /** Directory (relative to rootDir) served for kind=static */
    output: z.string().min(1).max(255).regex(SAFE_OUTPUT_DIR_RE, OUTPUT_DIR_MESSAGE).optional(),
    install: z.enum(['auto', 'npm', 'pnpm', 'yarn', 'pip', 'uv', 'poetry', 'none']).optional(),
  })
  .strict();

const runSchema = z
  .object({
    /** Start command for kind=node, e.g. "node dist/server/entry.mjs" */
    command: z.string().min(1).optional(),
    /** Health check path polled after restart (default "/") */
    healthcheckPath: z
      .string()
      .startsWith('/')
      .max(512)
      .regex(/^\/[A-Za-z0-9/_\-.?=&%]*$/, 'only URL path/query characters allowed')
      .optional(),
    /**
     * Shell command that brings the database schema in line with THIS commit's
     * code; the deploy pipeline runs it between the `env` and `restart` steps.
     *
     * WHY IT LIVES IN THE FILE AND NOT IN THE PANEL. The migration command is
     * part of the code: it changes together with the schema, ships in the same
     * commit and is rolled back with it. A panel field has none of those
     * properties — it drifts away from the code silently, and the deploy that
     * finally notices is the one running the previous release's migrator
     * against this release's schema. So the file is the ONLY source: there is
     * no DB column for this and none is to be added — a second source of truth
     * is exactly the illness fix A1 cured (invariant 19, docs/map/pipeline.md).
     *
     * Optional: a project with no migrations declares nothing and sees no
     * `migrate` step at all.
     */
    migrate: z.string().min(1).optional(),
    /** NON-secret env defaults; secrets belong in the panel only */
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();

/** Subdirectory of the repo that is the app root (monorepos) */
const rootDirSchema = z
  .string()
  .max(255)
  .regex(/^(?!.*\.\.)(?!\/)[a-zA-Z0-9][a-zA-Z0-9/_. -]*$/, 'no ".." or leading "/"');

/** systemd resource limits (mirrors server/src/pipeline/systemd-unit.ts MEM_MAX_RE/CPU_QUOTA_RE) */
const memMaxSchema = z.string().regex(/^\d+[KMGT]?$/, 'Memory limit like 512M or 2G');
const cpuQuotaSchema = z.string().regex(/^\d+%$/, 'CPU quota like 50% or 150%');

/**
 * Domain regex (mirrors server/src/services/caddy-service.ts DOMAIN_RE —
 * duplicated rather than imported so @fd/shared never depends on server
 * code). Rejects bare IPv4 addresses too: a `domain` field names a routable
 * hostname, not an IP.
 */
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const domainSchema = z
  .string()
  .max(253)
  .regex(DOMAIN_RE, 'Must be a valid domain, e.g. example.com')
  .refine((v) => !IPV4_RE.test(v), 'Must be a domain name, not a bare IP address')
  .refine((v) => /\.[a-z]{2,}$/i.test(v), 'domain must end in an alphabetic TLD');

/**
 * Cache lifetime handed to a browser for a content-hashed asset.
 *
 * A year with `immutable` is the standard value for build output whose file
 * name changes whenever its bytes do (`BaseLayout.Di4Pqxy0.css`) — the URL IS
 * the version, so a revalidation request can never learn anything new.
 */
export const DEFAULT_ASSETS_CACHE_CONTROL = 'public, max-age=31536000, immutable';

const assetPathSchema = z
  .string()
  .min(1)
  .max(255)
  .startsWith('/', 'a path matcher must start with "/"')
  .regex(/^(?!.*\.\.)[A-Za-z0-9/_.*-]+$/, 'no "..", spaces or special characters');

/**
 * Verbatim `Cache-Control` response header.
 *
 * The character class is the security boundary, not cosmetics: this string is
 * written straight into a response header, so a CR/LF here would let a repo's
 * config file inject headers of its own.
 */
const cacheControlSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9 ,;.=_"-]+$/, 'only header-safe characters (no newlines)');

/** Общий потолок матчеров на весь блок `assets`, как бы они ни были разложены по правилам. */
const MAX_ASSET_PATHS = 20;

/**
 * Одна группа путей со СВОИМ `Cache-Control` (§8.8).
 *
 * Зачем отдельные правила. Одного заголовка на весь блок хватало ровно до
 * первого настоящего переноса: хешированная сборка (`/_astro/*`, шрифты) хочет
 * год и `immutable` — имя файла и есть версия, — а нехешированная статика из
 * `public/` (`/images/*`, логотипы, OG-карточки) обязана жить недели со
 * `stale-while-revalidate`, иначе подменённая картинка застревает в кэшах
 * браузеров на год и починить это нечем: адрес у неё прежний. При переносе FNO
 * и La Villa Pine из-за этого в блок вошли только хешированные пути, а
 * `/images/*` остались на Node с `max-age=0` — регресс против ручного
 * Caddyfile, где у них было 30 дней + SWR.
 *
 * `cacheControl`/`fallback` необязательны: правило без них берёт блочные
 * значения (а те — платформенный дефолт), поэтому «год всем, кроме картинок»
 * пишется одной строчкой исключения.
 */
const assetRuleSchema = z
  .object({
    paths: z.array(assetPathSchema).min(1).max(MAX_ASSET_PATHS),
    cacheControl: cacheControlSchema.optional(),
    fallback: z.enum(['proxy', '404']).optional(),
  })
  .strict();

/**
 * Static files of a PROCESS service (node/python), served straight off disk by
 * the web server instead of through the app.
 *
 * WHY THIS EXISTS. An SSR/hybrid framework ships its own static output —
 * Astro's `dist/client`, 333 MB across 5633 files on the site that motivated
 * this — and its node adapter serves those files itself with
 * `cache-control: public, max-age=0`. That header forces a browser to
 * revalidate every hashed asset on every visit, which is pure waste by
 * construction (the hash in the file name already answers "did it change?"),
 * and every one of those revalidations is a round trip through Node instead of
 * off the disk. Measured on the live host: 1.06 s TTFB for one CSS file.
 *
 * Declaring `assets` moves those paths to the web server's `file_server` with a
 * real Cache-Control. Opt-in only — an app that generates or rewrites something
 * under those paths at run time must keep serving it itself.
 */
const assetsSchema = z
  .object({
    /**
     * Directory holding the files, relative to rootDir — e.g. `dist/client`.
     * Same shape rule as `build.output`: no "..", no leading "/".
     *
     * ОДИН на весь блок и на все правила: пайплайн выдаёт веб-серверу права
     * ровно на этот каталог (`grantAssetAccess`), а Caddy резолвит его через
     * симлинк `current`. Разные корни у разных правил потребовали бы N грантов
     * и N докрутов — отдельная задача, не эта.
     */
    root: z.string().min(1).max(255).regex(SAFE_OUTPUT_DIR_RE, OUTPUT_DIR_MESSAGE),
    /**
     * Request paths served from `root`, as Caddy path matchers (`/_astro/*`).
     * Everything else still goes to the app.
     *
     * Необязательно с §8.8 — краткая запись ПЕРВОГО правила (вместе с
     * блочными `cacheControl`/`fallback`). Блок обязан объявить `paths` или
     * `rules[]`, иначе раздавать нечего.
     */
    paths: z.array(assetPathSchema).min(1).max(MAX_ASSET_PATHS).optional(),
    /**
     * Cache-Control первого правила и значение по умолчанию для остальных;
     * при полном отсутствии — {@link DEFAULT_ASSETS_CACHE_CONTROL}.
     */
    cacheControl: cacheControlSchema.optional(),
    /**
     * What happens when the file is not on disk. `proxy` (default) hands the
     * request to the app — so declaring a path that the app also serves cannot
     * break it. `404` answers directly.
     */
    fallback: z.enum(['proxy', '404']).optional(),
    /** Дополнительные группы путей со своими заголовками — см. {@link assetRuleSchema}. */
    rules: z.array(assetRuleSchema).min(1).max(MAX_ASSET_PATHS).optional(),
  })
  .strict()
  .superRefine((assets, ctx) => {
    const groups = [
      ...(assets.paths ? [assets.paths] : []),
      ...(assets.rules ?? []).map((r) => r.paths),
    ];
    if (groups.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['paths'],
        message: "assets must declare 'paths' or 'rules[]' — otherwise there is nothing to serve",
      });
      return;
    }

    const all = groups.flat();
    if (all.length > MAX_ASSET_PATHS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rules'],
        message: `assets declares ${all.length} path matchers — at most ${MAX_ASSET_PATHS} across the whole block`,
      });
    }

    // Один и тот же матчер в двух правилах — это два разных Cache-Control на
    // один адрес, и победителя выбирает порядок субмаршрутов, о чём владелец
    // не узнает никогда. Громко.
    const seen = new Set<string>();
    for (const path of all) {
      if (seen.has(path)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['rules'],
          message: `duplicate path matcher "${path}" — one matcher can belong to only one rule`,
        });
      }
      seen.add(path);
    }
  });

export type AssetsConfig = z.infer<typeof assetsSchema>;

/** Одна разрешённая группа путей: заголовок и поведение промаха уже подставлены. */
export interface ResolvedAssetRule {
  paths: string[];
  cacheControl: string;
  fallback: 'proxy' | '404';
}

/**
 * {@link AssetsConfig} with every default filled in — what the pipeline stores
 * and Caddy renders.
 *
 * Форма НАРОЧНО плоская для первого правила: блок с одним правилом (а таких
 * подавляющее большинство и все существующие) разрешается байт-в-байт так же,
 * как до §8.8 — без ключа `rules`. От этого зависят и колонка
 * `services.static_assets` (её читает `parseStoredAssets` той же схемой), и
 * frozen-проверки рендера Caddy. Все правила разом — {@link assetRules}.
 */
export interface ResolvedAssets extends ResolvedAssetRule {
  root: string;
  /** Правила ПОСЛЕ первого; ключ отсутствует, когда правило одно. */
  rules?: ResolvedAssetRule[];
}

/**
 * Все правила блока в порядке файла — единственный правильный способ обойти
 * `assets` при рендере. Первое лежит плоско в самом блоке (см.
 * {@link ResolvedAssets}), поэтому «просто `assets.rules`» потеряло бы его.
 */
export function assetRules(assets: ResolvedAssets): ResolvedAssetRule[] {
  return [
    { paths: assets.paths, cacheControl: assets.cacheControl, fallback: assets.fallback },
    ...(assets.rules ?? []),
  ];
}

function resolveAssets(assets: AssetsConfig | undefined | null): ResolvedAssets | null {
  if (!assets) return null;
  const blockCache = assets.cacheControl ?? DEFAULT_ASSETS_CACHE_CONTROL;
  const blockFallback = assets.fallback ?? 'proxy';
  const groups: ResolvedAssetRule[] = [
    ...(assets.paths
      ? [{ paths: assets.paths, cacheControl: blockCache, fallback: blockFallback }]
      : []),
    ...(assets.rules ?? []).map((rule) => ({
      paths: rule.paths,
      cacheControl: rule.cacheControl ?? blockCache,
      fallback: rule.fallback ?? blockFallback,
    })),
  ];
  // Пустым groups быть не может — схема этого не пропускает; но `parseStoredAssets`
  // читает и чужие строки, поэтому опираться на это нельзя.
  const first = groups[0];
  if (!first) return null;
  const rest = groups.slice(1);
  return {
    root: assets.root,
    paths: first.paths,
    cacheControl: first.cacheControl,
    fallback: first.fallback,
    ...(rest.length > 0 ? { rules: rest } : {}),
  };
}

/**
 * Read an `assets` block back out of the `services.static_assets` DB column.
 *
 * Returns null for anything that doesn't validate — no throw. Caddy config is
 * rendered from these rows for EVERY site on a server at once, so one row
 * holding junk (a hand-edited DB, a value written by a future version) must
 * cost that one site its disk shortcut, not take routing down for the whole
 * host. Re-validating rather than trusting the column also means a value
 * smuggled past the panel still cannot inject a response header.
 */
export function parseStoredAssets(raw: string | null | undefined): ResolvedAssets | null {
  if (!raw) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = assetsSchema.safeParse(json);
  return parsed.success ? resolveAssets(parsed.data) : null;
}

/** Shared message for the one place `assets` makes no sense — see the callers. */
const ASSETS_ON_STATIC =
  "a static service is already served from disk — 'assets' is only for node/python services";

/**
 * A single service entry inside `services[]` (spec §5.2/§5.3, Task 4 of
 * Phase 2). Reuses the exact same build/run/rootDir sub-schemas as the
 * legacy top-level fields — a service is structurally the same shape as the
 * legacy single-service file, plus `name`/`runtime` (required) and
 * `resources`. `domain` is retained only to produce an actionable rejection
 * for older repository files; hostnames belong to the authenticated panel.
 */
export const serviceEntrySchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(32)
      .regex(
        /^[a-z0-9][a-z0-9-]*$/,
        'lowercase alphanumeric with hyphens, starting with alphanumeric',
      ),
    /** REQUIRED per-service — unlike the legacy top-level field, there's no project-row fallback here */
    runtime: z.enum(['static', 'node', 'python']),
    /** web | worker; default 'web' is applied at resolve time, not here */
    role: z.enum(['web', 'worker']).optional(),
    rootDir: rootDirSchema.optional(),
    build: buildSchema.optional(),
    run: runSchema.optional(),
    /** Static files this service hands to the web server instead of serving itself. */
    assets: assetsSchema.optional(),
    domain: domainSchema.optional(),
    nodeVersion: z.enum(['18', '20', '22', '24']).optional(),
    pythonVersion: z.enum(['3.10', '3.11', '3.12', '3.13']).optional(),
    resources: z
      .object({
        memMax: memMaxSchema.optional(),
        cpuQuota: cpuQuotaSchema.optional(),
        limitNofile: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    // role:'worker' + runtime:'static' would silently collapse at resolve
    // time (static has no process) — reject it loudly instead.
    if (entry.runtime === 'static' && entry.role === 'worker') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['role'],
        message:
          "a static service has no process, so role cannot be 'worker' (use runtime node/python)",
      });
    }

    // `assets` on a static service would be a silent no-op — file_server
    // already serves the whole outputDir off disk there. Loud, not ignored.
    if (entry.runtime === 'static' && entry.assets) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['assets'], message: ASSETS_ON_STATIC });
    }

    if (entry.runtime === 'static' && entry.run) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['run'],
        message: "runtime 'static' has no process — 'run' is not allowed",
      });
    } else if (entry.runtime !== 'static') {
      const role = entry.role ?? 'web';
      if (!entry.run?.command) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['run', 'command'],
          message: `${role} services (runtime '${entry.runtime}') require run.command`,
        });
      }
      if (role === 'worker') {
        if (entry.run?.healthcheckPath) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['run', 'healthcheckPath'],
            message: 'worker services must not set a healthcheckPath',
          });
        }
      }
    }

    // Repository contributors are allowed to describe how code runs, not to
    // claim hostnames in the server-wide Caddy registry. Domain attachment is
    // an authenticated panel operation which checks reserved names and the
    // current owner before writing the DB row. Keeping the key in the schema
    // lets old configs fail with an actionable migration message instead of a
    // generic "unrecognized key" error.
    if (entry.domain) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['domain'],
        message: 'service domains must be attached in the Freim Deploy panel, not frostdeploy.json',
      });
    }

    // Install coherence per this entry's own runtime — always known here
    // (unlike the top-level check, no "unpinned" branch to fall back on).
    checkInstallCoherence(entry.build?.install, entry.runtime, ctx, ['build', 'install']);
  });

export type ServiceEntry = z.infer<typeof serviceEntrySchema>;

/**
 * frostdeploy.json — per-repo deploy configuration (like vercel.json).
 * Lives in the repo root (or rootDir for monorepos). Everything is optional;
 * precedence: file > project settings in DB > auto-detection.
 */
export const frostdeployConfigSchema = z
  .object({
    $schema: z.string().optional(),
    /** static — files behind CDN/file_server; node — long-running process */
    kind: z.enum(['static', 'node']).optional(),
    build: buildSchema.optional(),
    run: runSchema.optional(),
    /** Static files this project hands to the web server instead of serving itself (kind=node only). */
    assets: assetsSchema.optional(),
    rootDir: rootDirSchema.optional(),
    nodeVersion: z.enum(['18', '20', '22', '24']).optional(),
    runtime: z.enum(['static', 'node', 'python']).optional(),
    role: z.enum(['web', 'worker']).optional(),
    pythonVersion: z.enum(['3.10', '3.11', '3.12', '3.13']).optional(),
    /** Multiservice mode (spec §5.2) — mutually exclusive with the legacy single-service fields above */
    services: z.array(serviceEntrySchema).min(1).max(10).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.services) {
      const legacyKeys = ['kind', 'build', 'run', 'assets', 'rootDir', 'runtime', 'role'] as const;
      const present = legacyKeys.filter((k) => data[k] !== undefined);
      if (present.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['services'],
          message: `services[] is mutually exclusive with top-level ${present.join(', ')} — use per-service fields instead`,
        });
      }

      const seen = new Set<string>();
      data.services.forEach((svc, idx) => {
        if (seen.has(svc.name)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['services', idx, 'name'],
            message: `duplicate service name "${svc.name}" — names must be unique within services[]`,
          });
        }
        seen.add(svc.name);
      });

      return;
    }

    if (data.role === 'worker' && data.run?.healthcheckPath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'worker services must not set a healthcheckPath',
      });
    }

    // LIMITATION: this schema only ever sees the frostdeploy.json file, never
    // the project's DB row. `resolveDeployConfig` derives the *actual* runtime
    // as `file.runtime ?? (kind === 'static' ? 'static' : 'node')` where
    // `kind = file.kind ?? project.kind` — so when the file pins neither
    // `runtime` nor `kind`, the effective runtime depends on the project row
    // and is unknowable here. In that case (e.g. a file with only
    // `build.install`) an incoherent value is NOT caught at parse time; it
    // still degrades to the silent 'auto' fallback downstream. Only pin
    // `runtime` (or `kind`) in the file if you want this check to catch a
    // mismatched `install`.
    const effectiveRuntime =
      data.runtime ??
      (data.kind !== undefined ? (data.kind === 'static' ? 'static' : 'node') : undefined);
    checkInstallCoherence(data.build?.install, effectiveRuntime, ctx, ['build', 'install']);

    // Same limitation as above: only caught when the file itself pins the
    // runtime. When it doesn't, `resolveDeployConfig` drops the block instead.
    if (data.assets && effectiveRuntime === 'static') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['assets'], message: ASSETS_ON_STATIC });
    }
  });

export type FrostdeployConfig = z.infer<typeof frostdeployConfigSchema>;

/** Node-relevant subset of `ResolvedDeployConfig.install`. */
export type NodeInstallPreference = 'auto' | 'npm' | 'pnpm' | 'yarn' | 'none';
/** Python-relevant subset of `ResolvedDeployConfig.install`. */
export type PythonInstallPreference = 'auto' | 'pip' | 'uv' | 'poetry' | 'none';

export interface ResolvedDeployConfig {
  kind: 'static' | 'node';
  buildCommand: string | null;
  /**
   * Команду сборки НИКТО не задавал — это наше умолчание `npm run build`
   * (MS-F2, живой прогон 2026-09-03).
   *
   * Разница принципиальная и стоила целого прогона. Явная команда —
   * утверждение владельца: не выполнилась, значит деплой обязан упасть
   * громко. Умолчание — наша догадка о репозитории, который мы к этому
   * моменту уже держим в руках: если в `package.json` нет скрипта `build`,
   * догадка заведомо неверна, и запускать её означает гарантированный отказ
   * `npm error Missing script: "build"` вместо честного «шага сборки нет».
   *
   * Проверяет это пайплайн (`deploy-pipeline.ts`), а не резолвер: репозиторий
   * появляется только после checkout, а здесь чистая функция без доступа к
   * диску.
   */
  buildCommandIsDefault: boolean;
  outputDir: string;
  install: NodeInstallPreference | PythonInstallPreference;
  startCommand: string | null;
  /**
   * Shell command that migrates the database schema, or null when the project
   * declares none (and then no `migrate` step is emitted at all).
   *
   * File-only, like `assets`: `ProjectDeployDefaults` mirrors the projects row
   * and that row has no column for it — deliberately, see `runSchema.migrate`.
   */
  migrateCommand: string | null;
  healthcheckPath: string;
  fileEnv: Record<string, string>;
  rootDir: string | null;
  nodeVersion: string | null;
  runtime: 'static' | 'node' | 'python';
  role: 'web' | 'worker';
  pythonVersion: string | null;
  /**
   * Static files served off disk by the web server rather than by this
   * service. null = everything goes through the app (the default, and the only
   * possibility for a static service, which is already served off disk).
   */
  assets: ResolvedAssets | null;
}

export interface ProjectDeployDefaults {
  kind: 'static' | 'node';
  buildCmd: string | null;
  startCmd: string | null;
  outputDir: string | null;
  rootDir: string | null;
  /**
   * The project row's language/process runtime (DB column `appRuntime` —
   * named differently there to avoid colliding with the DB's own `runtime`
   * column, which means something else: systemd|docker). null/omitted on
   * rows that predate Task 1.7, or when the caller doesn't track it.
   */
  runtime?: 'static' | 'node' | 'python' | null;
  role?: 'web' | 'worker' | null;
}

/**
 * Merge precedence: frostdeploy.json > project row in DB > kind-derived
 * fallback. The DB row itself was seeded from auto-detection at project
 * creation (or explicitly set via the create/update project APIs — Task 1.7).
 */
export function resolveDeployConfig(
  project: ProjectDeployDefaults,
  file: FrostdeployConfig | null,
): ResolvedDeployConfig {
  const kind = file?.kind ?? project.kind;
  const runtime = file?.runtime ?? project.runtime ?? (kind === 'static' ? 'static' : 'node');
  const role = file?.role ?? project.role ?? 'web';
  // The 'npm run build' fallback predates runtime=python (it was written
  // when a project was only ever kind=static|node, both commonly built with
  // an npm script) — preserved as-is for static/node. python defaults to no
  // build step instead: most python deploys need none (see the worker
  // example in FROSTDEPLOY-JSON.md), and guessing a node command for them
  // breaks the build step outright, since the app dir has no package.json
  // (Finding I1 — the docs promise no build command needed).
  const buildExplicit = file?.build?.command !== undefined || project.buildCmd != null;
  const buildCommand =
    file?.build?.command !== undefined
      ? file.build.command
      : (project.buildCmd ?? (runtime === 'python' ? null : 'npm run build'));
  const startCommand = file?.run?.command ?? project.startCmd;

  if ((runtime === 'node' || runtime === 'python') && !startCommand) {
    throw new Error('runtime node/python requires a start command (run.command)');
  }

  return {
    kind,
    buildCommand,
    buildCommandIsDefault: !buildExplicit && buildCommand !== null,
    outputDir: file?.build?.output ?? project.outputDir ?? 'dist',
    install: file?.build?.install ?? 'auto',
    startCommand: runtime === 'static' ? null : startCommand,
    // File-only by design (no project-row fallback exists to fall back to).
    // Static keeps it too: a static service has no `run` block at all, so the
    // value can only ever be null here.
    migrateCommand: file?.run?.migrate ?? null,
    healthcheckPath: file?.run?.healthcheckPath ?? '/',
    fileEnv: file?.run?.env ?? {},
    rootDir: file?.rootDir ?? project.rootDir,
    nodeVersion: file?.nodeVersion ?? null,
    runtime,
    role,
    pythonVersion: file?.pythonVersion ?? null,
    // File-only, exactly like nodeVersion/pythonVersion: `ProjectDeployDefaults`
    // mirrors the projects row, which has no assets column. Dropping the block
    // when the project resolves to static mirrors `startCommand` above — and it
    // is the ONLY guard for a file that pins neither runtime nor kind, which the
    // schema cannot judge (see its superRefine).
    assets: runtime === 'static' ? null : resolveAssets(file?.assets),
  };
}

/**
 * Narrow `ResolvedDeployConfig.install` down to the node-relevant subset for
 * callers of `detectInstallPlan` (a python-only value there — 'pip'/'uv'/
 * 'poetry' — can't reach node install detection in practice: it only runs
 * when `resolved.runtime !== 'python'`, and the caller passing anything else
 * would itself be a bug). Written as an exhaustive switch (no `as`/`as any`)
 * so a new install value added to the union without updating this function
 * fails typecheck instead of silently falling through.
 */
export function toNodeInstallPreference(
  install: ResolvedDeployConfig['install'],
): NodeInstallPreference {
  switch (install) {
    case 'auto':
    case 'npm':
    case 'pnpm':
    case 'yarn':
    case 'none':
      return install;
    case 'pip':
    case 'uv':
    case 'poetry':
      return 'auto';
  }
}

/** Python counterpart of {@link toNodeInstallPreference}, for `detectPythonInstall`. */
export function toPythonInstallPreference(
  install: ResolvedDeployConfig['install'],
): PythonInstallPreference {
  switch (install) {
    case 'auto':
    case 'pip':
    case 'uv':
    case 'poetry':
    case 'none':
      return install;
    case 'npm':
    case 'pnpm':
    case 'yarn':
      return 'auto';
  }
}

/**
 * Subset of a `services` DB table row that `resolveServices` needs — kept
 * independent of drizzle's row type so @fd/shared never gains a dependency
 * on @fd/db.
 */
export interface ServiceRowLike {
  id: string;
  name: string;
  runtime: 'static' | 'node' | 'python';
  role: 'web' | 'worker';
  rootDir: string | null;
  buildCmd: string | null;
  /** Plain string on the DB row (not the typed install union) — narrowed via {@link narrowDbInstall}. */
  install: string;
  outputDir: string | null;
  startCmd: string | null;
  healthcheckPath: string;
  port: number | null;
  serviceName: string;
  domain: string | null;
  memMax: string | null;
  cpuQuota: string | null;
  limitNofile: number | null;
  extraPath: string | null;
  nodeVersion: string | null;
  pythonVersion: string | null;
  /** Already parsed out of the row's `static_assets` JSON column — see {@link parseStoredAssets}. */
  assets: ResolvedAssets | null;
}

/** A single resolved service, ready for the deploy pipeline (spec §5.4). */
export interface ResolvedService extends ResolvedDeployConfig {
  /** 'app' in legacy mode; the services[] entry name in multi mode */
  name: string;
  /** systemd unit / db serviceName: fd-<project> (legacy) | fd-<project>-<name> (new multi) */
  serviceName: string;
  domain: string | null;
  /** From the db row — ports are allocated by the deploy pipeline, not here */
  port: number | null;
  /** null = no matching db row yet, the pipeline must create one */
  dbServiceId: string | null;
  action: 'keep' | 'create';
  memMax: string | null;
  cpuQuota: string | null;
  limitNofile: number | null;
  extraPath: string | null;
}

/** Result of merging `frostdeploy.json` with the project's `services` DB rows (spec §5.4). */
export interface ResolvedProjectServices {
  mode: 'legacy' | 'multi';
  /** Order = file order (multi) / [the single service] (legacy) */
  services: ResolvedService[];
  /** DB rows with no counterpart in `resolved.services` — pipeline must tear these down. Empty in legacy mode. */
  teardown: ServiceRowLike[];
}

/**
 * ЕДИНСТВЕННОЕ правило «кто у проекта главный» — первый в списке сервис,
 * который вообще может отвечать по HTTP (`runtime: 'static'` или `role: 'web'`).
 * Если таких нет (проект из одних воркеров) — первый сервис списка, чтобы
 * `projects.kind`/`port` зеркалили хоть что-то, а не ничего.
 *
 * Primary получает платформенный адрес `<project>.<platform>` и все домены
 * проекта; остальные `web`/`static` маршрутизируются только через собственный
 * `domain` (docs/FROSTDEPLOY-JSON.md, раздел «Роутинг»).
 *
 * **Правило одно, а спрашивающих трое**, и все обязаны получить один ответ:
 * `pickPrimary` (пайплайн, поверх `ResolvedService`), `pickPrimaryService`
 * (Caddy + маршрут адресов проекта, поверх строки БД) и зеркало
 * `projects.kind`/`port`. Разные ответы — это адрес на одном сервисе и панель
 * про другой, молча. Поэтому функция дженерик по форме элемента: ей нужны
 * ровно `runtime` и `role`, а не конкретный тип.
 *
 * **Ответ зависит от ПОРЯДКА списка**, и порядок этот — файловый: `services[]`
 * из `frostdeploy.json` (multi), либо `serviceResolveOrder` для строк БД
 * (`sort_order` — слепок того же файлового порядка). До 2026-09-01 строки БД
 * сортировались только по `created_at`, и сервис, чья строка родилась позже
 * соседей, не мог стать primary, как бы высоко он ни стоял в файле, — так
 * платформенный адрес InstaSlider уехал с сайта на бэкенд.
 *
 * `undefined` только на пустом списке.
 */
export function pickPrimaryOf<
  T extends { runtime: 'static' | 'node' | 'python'; role: 'web' | 'worker' },
>(list: readonly T[]): T | undefined {
  return list.find((s) => s.runtime === 'static' || s.role === 'web') ?? list[0];
}

/** Install values a DB row (or a hand-built FrostdeployConfig) might legitimately carry. */
const KNOWN_INSTALL_VALUES = [
  'auto',
  'npm',
  'pnpm',
  'yarn',
  'pip',
  'uv',
  'poetry',
  'none',
] as const;

function isKnownInstall(value: string): value is (typeof KNOWN_INSTALL_VALUES)[number] {
  return (KNOWN_INSTALL_VALUES as readonly string[]).includes(value);
}

/**
 * `ServiceRowLike.install` is a plain `string` (the DB doesn't enforce the
 * typed union) — narrow it against the known install values, falling back to
 * 'auto' for anything unrecognized (e.g. a value written by a future/older
 * version of this code) instead of an unsound cast.
 */
function narrowDbInstall(value: string): NodeInstallPreference | PythonInstallPreference {
  return isKnownInstall(value) ? value : 'auto';
}

const SERVICE_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
/** project name (≤64) + '-' + service name (≤32) + 'fd-' prefix (3) = 100 */
const MAX_SERVICE_NAME_LEN = 64 + 32 + 4;

/** Defensive check on the *resolved* serviceName — mirrors validateServiceName's rule (server-side). */
function assertValidServiceName(serviceName: string, forService: string): void {
  if (!SERVICE_NAME_RE.test(serviceName) || serviceName.length > MAX_SERVICE_NAME_LEN) {
    throw new Error(
      `resolved serviceName '${serviceName}' for service '${forService}' is invalid — ` +
        `must match ${SERVICE_NAME_RE} and be ≤${MAX_SERVICE_NAME_LEN} characters`,
    );
  }
}

/**
 * Resolve a single db `services` row into a `ResolvedService` with NO file
 * overrides — a pure "keep this row exactly as it stands" resolution used for
 * the non-primary rows of a DB-driven multi deploy (see {@link resolveServices}
 * precedence note). Mirrors the multi-path field rules (python build defaults
 * to null / 'npm run build' otherwise; static has no process; a node/python
 * process service requires a start command) but sources every field from the
 * db row rather than a file entry.
 */
function resolveKeptDbRow(row: ServiceRowLike): ResolvedService {
  const buildCommand = row.buildCmd ?? (row.runtime === 'python' ? null : 'npm run build');
  const buildIsDefault = row.buildCmd == null && buildCommand !== null;
  const rawStartCommand = row.startCmd ?? null;
  if ((row.runtime === 'node' || row.runtime === 'python') && !rawStartCommand) {
    throw new Error(
      `service '${row.name}': runtime '${row.runtime}' requires a start command (run.command)`,
    );
  }
  assertValidServiceName(row.serviceName, row.name);

  return {
    kind: row.runtime === 'static' ? 'static' : 'node',
    buildCommand,
    buildCommandIsDefault: buildIsDefault,
    outputDir: row.outputDir ?? 'dist',
    install: narrowDbInstall(row.install),
    startCommand: row.runtime === 'static' ? null : rawStartCommand,
    // No file entry backs this row, and the DB stores no migration command by
    // design (see `runSchema.migrate`) — so there is nothing to resolve from.
    migrateCommand: null,
    healthcheckPath: row.healthcheckPath ?? '/',
    fileEnv: {},
    rootDir: row.rootDir ?? null,
    nodeVersion: row.nodeVersion ?? null,
    runtime: row.runtime,
    role: row.role,
    pythonVersion: row.pythonVersion ?? null,
    assets: row.runtime === 'static' ? null : row.assets,
    name: row.name,
    serviceName: row.serviceName,
    domain: row.domain ?? null,
    port: row.port ?? null,
    dbServiceId: row.id,
    action: 'keep',
    memMax: row.memMax ?? null,
    cpuQuota: row.cpuQuota ?? null,
    limitNofile: row.limitNofile ?? null,
    extraPath: row.extraPath ?? null,
  };
}

/**
 * Merge `frostdeploy.json` with the project's `services` DB rows into the
 * list the deploy pipeline actually runs, plus which DB rows to tear down
 * (spec §5.4, D-P2-2/D-P2-3).
 *
 * Precedence (spec: файл > БД > автодетект). Three cases turn on whether the
 * file declares `services[]` and how many db rows the project already has:
 *
 * - **`file.services` present → multi (file-driven)**: each entry is merged
 *   file > matching db row (by `name`) > default, field by field, using the
 *   same default rules as {@link resolveDeployConfig} (python build command
 *   defaults to null, 'npm run build' otherwise only when neither file nor db
 *   supplied one; static has no process; web/worker process services require a
 *   start command). A db row whose name isn't in the file becomes `teardown`
 *   — this is the ONLY case that ever tears rows down. The file is authoritative:
 *   omitting a service from `services[]` is an explicit "remove it" instruction.
 *
 * - **No `file.services`, >1 db row → multi (DB-driven)** (review I-1): the
 *   file is *silent* about the service topology, so the DB rows are
 *   authoritative — this is the wizard/FNO flow (the wizard created several
 *   services, e.g. website + telegram-bot, and the repo simply carries no
 *   frostdeploy.json). Every db row is deployed and kept; NOTHING is torn down.
 *   Any top-level file fields (`kind`/`build`/`run`/`rootDir`/`runtime`/`role`)
 *   — if a top-level-only file exists at all — apply ONLY to the primary/first
 *   row (via {@link resolveDeployConfig}, since `project.defaults` mirrors the
 *   primary); the non-primary rows ignore them and resolve from their own db
 *   row alone. A top-level-only file alongside >1 rows is deliberately NOT an
 *   error — the extra rows just keep their db shape.
 *
 * - **No `file.services`, ≤1 db row → legacy**: exactly one `ResolvedService`,
 *   built by delegating to {@link resolveDeployConfig} (`project.defaults` is
 *   expected to already be derived from the primary/legacy db row) and taking
 *   name/serviceName/port/domain/limits straight from that row. Byte-identical
 *   to the pre-multiservice pipeline. No teardown ever.
 *
 * Teardown only ever happens on the file-driven multi path. A silent file
 * (no `services[]`) NEVER tears a db row down — the explicit `deleteService`
 * API is the only other removal path. This is the I-1 fix: previously a silent
 * file with >1 db row was treated as a legacy revert and silently deleted every
 * row past the first, wiping wizard-created services (e.g. the bot) on the very
 * first deploy of a repo that had no frostdeploy.json.
 *
 * serviceName (D-P2-3): a service that already exists in the db (by name,
 * including `name: 'app'` when the project is still on its legacy
 * `fd-<project>` unit) keeps its existing serviceName — a live unit is never
 * renamed out from under it. A brand-new service gets `fd-<project>-<name>`.
 */
export function resolveServices(
  project: { name: string; defaults: ProjectDeployDefaults },
  dbServices: ServiceRowLike[],
  file: FrostdeployConfig | null,
): ResolvedProjectServices {
  const fileServices = file?.services;

  if (!fileServices) {
    const primary = dbServices[0] ?? null;
    const resolved = resolveDeployConfig(project.defaults, file);
    const name = primary?.name ?? 'app';
    const serviceName = primary?.serviceName ?? `fd-${project.name}`;
    assertValidServiceName(serviceName, name);

    // The primary/first row: top-level file fields (if any) apply here, exactly
    // as they always have in legacy mode (project.defaults mirrors this row).
    const primaryService: ResolvedService = {
      ...resolved,
      name,
      serviceName,
      domain: primary?.domain ?? null,
      port: primary?.port ?? null,
      dbServiceId: primary?.id ?? null,
      action: primary ? 'keep' : 'create',
      memMax: primary?.memMax ?? null,
      cpuQuota: primary?.cpuQuota ?? null,
      limitNofile: primary?.limitNofile ?? null,
      extraPath: primary?.extraPath ?? null,
    };

    // DB-driven multi: a silent file plus >1 db row means the DB rows are the
    // topology (wizard/FNO). Deploy them ALL; tear down NOTHING (review I-1).
    // Non-primary rows resolve from their own db row, ignoring top-level file
    // fields (those belong to the primary alone).
    if (dbServices.length > 1) {
      const rest = dbServices.slice(1).map((row) => resolveKeptDbRow(row));
      return { mode: 'multi', services: [primaryService, ...rest], teardown: [] };
    }

    // True legacy: ≤1 db row, silent file. Byte-identical to the pre-multiservice
    // pipeline; no teardown on the silent-file path.
    return { mode: 'legacy', services: [primaryService], teardown: [] };
  }

  const dbByName = new Map(dbServices.map((row) => [row.name, row]));
  const fileNames = new Set(fileServices.map((entry) => entry.name));

  /**
   * УСЫНОВЛЕНИЕ собственной строки проекта (§9.7, дефект A2).
   *
   * Проект, созданный МИМО мастера (скриптом, импортом, чужим клиентом), из
   * репозитория с `services[]` получает строку под историческим именем `app`.
   * Файл зовёт свой primary иначе (`web`), совпадения по имени нет — и раньше
   * это давало пару «создать новую строку + снести старую». Снос отложен до
   * УСПЕХА деплоя (`runTeardown`), поэтому первый же упавший деплой оставлял
   * двойника в БД навсегда, а он ещё и сдвигал порядок строк, уводя
   * платформенный адрес на чужой сервис.
   *
   * Дешевле и честнее переиспользовать ту же строку: она и есть собственный
   * сервис проекта, просто названный иначе. Что при этом сохраняется, а не
   * пересоздаётся: `serviceName` (то есть ЖИВОЙ systemd-юнит `fd-<проект>` без
   * суффикса — D-P2-3), выделенный порт и собственные env-переменные сервиса
   * (они висят на `service_id`, и снос строки уносил бы их каскадом).
   *
   * Условия нарочно узкие — усыновляем ТОЛЬКО собственную строку проекта
   * (`serviceName === fd-<проект>`, такая может быть лишь одна) и только под
   * ПЕРВУЮ запись файла, и только когда та не нашла себе строку по имени. Всё
   * остальное — настоящий мусор, и его по-прежнему сносит teardown.
   *
   * Идемпотентно: следующий деплой пройдёт тем же путём (в БД по-прежнему нет
   * строки с именем `web`), поэтому второй строки не появится никогда.
   *
   * Колонку `name` этой строки пишет пайплайн: `ensureServiceRow` кладёт её в
   * набор полей вместе с остальными (правка волны 3), поэтому усыновлённая
   * строка получает имя из файла и панель больше не показывает прежнее.
   * Учти при чтении соседнего кода: имя пишется в начале мультиветки, ВНЕ
   * транзакции деплоя, — деплой, упавший на сборке, оставляет строку уже
   * переименованной. Это тот же класс, что `domain`/`buildCmd`/`sort_order`
   * (инвариант 19 карты пайплайна), а не свойство усыновления.
   */
  const ownServiceName = `fd-${project.name}`;
  const firstEntry = fileServices[0];
  const adopted =
    firstEntry && !dbByName.has(firstEntry.name)
      ? (dbServices.find((row) => row.serviceName === ownServiceName && !fileNames.has(row.name)) ??
        null)
      : null;

  const services: ResolvedService[] = fileServices.map((entry): ResolvedService => {
    const dbRow = dbByName.get(entry.name) ?? (entry === firstEntry ? adopted : null);

    // Mirrors resolveDeployConfig's buildCommand default rule exactly, just
    // sourced from the matching db row instead of the project defaults.
    const buildCommand =
      entry.build?.command !== undefined
        ? entry.build.command
        : (dbRow?.buildCmd ?? (entry.runtime === 'python' ? null : 'npm run build'));
    // MS-F2: `build: { install: "none" }` — БЕЗ `command` — это самый частый
    // способ сказать «сборки нет» в мультисервисном файле, и именно на нём
    // умолчание подставляло `npm run build` сервису, у которого такого
    // скрипта нет. Живой прогон 2026-09-03: фикстура fd-test-multiservice@main
    // падала ровно так.
    const buildIsDefault =
      entry.build?.command === undefined && dbRow?.buildCmd == null && buildCommand !== null;

    const rawStartCommand = entry.run?.command ?? dbRow?.startCmd ?? null;
    if ((entry.runtime === 'node' || entry.runtime === 'python') && !rawStartCommand) {
      throw new Error(
        `service '${entry.name}': runtime '${entry.runtime}' requires a start command (run.command)`,
      );
    }
    const startCommand = entry.runtime === 'static' ? null : rawStartCommand;

    const install = entry.build?.install ?? (dbRow ? narrowDbInstall(dbRow.install) : 'auto');
    const serviceName = dbRow?.serviceName ?? `fd-${project.name}-${entry.name}`;
    assertValidServiceName(serviceName, entry.name);

    return {
      kind: entry.runtime === 'static' ? 'static' : 'node',
      buildCommand,
      buildCommandIsDefault: buildIsDefault,
      outputDir: entry.build?.output ?? dbRow?.outputDir ?? 'dist',
      install,
      startCommand,
      // The one field with NO db-row fallback in this list: the command has a
      // single source, the file (see `runSchema.migrate`).
      migrateCommand: entry.run?.migrate ?? null,
      healthcheckPath: entry.run?.healthcheckPath ?? dbRow?.healthcheckPath ?? '/',
      fileEnv: entry.run?.env ?? {},
      rootDir: entry.rootDir ?? dbRow?.rootDir ?? null,
      nodeVersion: entry.nodeVersion ?? null,
      runtime: entry.runtime,
      role: entry.role ?? dbRow?.role ?? 'web',
      pythonVersion: entry.pythonVersion ?? null,
      // File > db row, same as every other field here. A static entry never
      // carries one (the schema rejects it) — the guard keeps a stale db row
      // from resurrecting a block through a runtime change.
      assets:
        entry.runtime === 'static' ? null : (resolveAssets(entry.assets) ?? dbRow?.assets ?? null),
      name: entry.name,
      serviceName,
      // A repository must never acquire a server-wide hostname. Only the
      // authenticated service-domain API may populate this DB field.
      domain: dbRow?.domain ?? null,
      port: dbRow?.port ?? null,
      dbServiceId: dbRow?.id ?? null,
      action: dbRow ? 'keep' : 'create',
      memMax: entry.resources?.memMax ?? dbRow?.memMax ?? null,
      cpuQuota: entry.resources?.cpuQuota ?? dbRow?.cpuQuota ?? null,
      limitNofile: entry.resources?.limitNofile ?? dbRow?.limitNofile ?? null,
      extraPath: dbRow?.extraPath ?? null,
    };
  });

  // Усыновлённая строка — не мусор: она деплоится под именем primary-записи
  // файла, и сносить её значило бы убить собственный юнит проекта.
  const teardown = dbServices.filter((row) => !fileNames.has(row.name) && row.id !== adopted?.id);

  return { mode: 'multi', services, teardown };
}

/** Parse + validate raw file content; throws with readable messages */
export function parseFrostdeployConfig(raw: string): FrostdeployConfig {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `frostdeploy.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const result = frostdeployConfigSchema.safeParse(json);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`frostdeploy.json validation failed:\n${issues}`);
  }
  return result.data;
}
