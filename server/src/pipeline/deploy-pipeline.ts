import { eq, and, inArray, isNotNull } from 'drizzle-orm';
import type { DbClient } from '@fd/db';
import { projects, servers, deployments, services, serviceResolveOrder } from '@fd/db';
import type { DeployJobPayload, Job } from '@fd/shared';
import {
  parseFrostdeployConfig,
  resolveServices,
  pickPrimaryOf,
  toNodeInstallPreference,
  toPythonInstallPreference,
  BUILD_EXPOSED_PREFIXES,
  isBuildExposed,
  parseStoredAssets,
  type ResolvedAssets,
  type ResolvedService,
  type ServiceRowLike,
  type ProjectDeployDefaults,
} from '@fd/shared';
import type { Executor } from '../lib/executor/index.js';
import { getExecutor, shellQuote, type PrivateKeyResolver } from '../lib/executor/index.js';
import { redactValues } from '../lib/executor/spawn.js';
import type { SSEEvent } from '../lib/sse.js';
import { appendDeployLog } from './deploy-logs.js';
import { logUnitJournalTail } from './journal-tail.js';
import { warnNodeVersionMismatch } from './node-version.js';
import { ensureSource, checkoutSha, readRepoFile } from './git.js';
import { detectInstallPlan } from './package-manager.js';
import { detectPythonInstall, pythonCacheEnv, assertVenvSupport, pipInstallCmd } from './python.js';
import { depInstallScript, finishDepSlot, resolveDepSlot } from './dep-store.js';
import type { DepSlot } from './dep-store.js';
import { frameworkCacheRoot, linkFrameworkCaches } from './framework-cache.js';
import {
  projectPaths,
  releaseName,
  ensureLayout,
  createRelease,
  linkSharedEnv,
  activateRelease,
  currentRelease,
  pruneReleases,
  validatePath,
  serviceEnvPath,
} from './release.js';
import {
  installUnit,
  restartUnit,
  enableUnit,
  unitStatus,
  removeUnit,
  stopUnit,
  unitProps,
} from './systemd-unit.js';
import {
  ensureProjectUser,
  applyProjectOwnership,
  removeProjectUser,
  deriveUnixUser,
} from './unix-user.js';
import {
  buildIsolationAvailable,
  isBuildUserName,
  buildIsolationNeeded,
  takeBuildOwnership,
  releaseBuildOwnership,
  runAsBuildUser,
  killBuildProcesses,
} from './build-user.js';
import { renderEnvFile } from './env-file.js';
import { renderCaddyConfig, applyCaddyConfig } from './caddy-config.js';
import { collectServerSites } from '../services/caddy-service.js';
// Shared with the project API's `envStale` flag — the banner and the pipeline
// must answer the same question the same way (see env-stale.ts).
import {
  envChangedSinceLastSuccess,
  servicesChangedSinceLastSuccess,
} from '../services/env-stale.js';
import { handleGuestDeployJob } from './guest-pipeline.js';
import {
  registerDeploy,
  markUncancellable,
  wasCancelRequested,
  unregisterDeploy,
  CANCEL_REASON_USER,
} from '../queue/cancel-registry.js';
import { runPredeploySnapshot } from '../services/backup-deploy-lock.js';
import { isServerBackupConfigured } from '../services/backup-provision.js';
import { refreshProjectFaviconInBackground } from '../services/favicon-service.js';
import { captureProjectScreenshotAfterDeploy } from '../services/screenshot-scheduler.js';

const DEPLOY_TIMEOUT_MS = 600_000;
const BUILD_TIMEOUT_MS = 600_000;

/**
 * Отмена деплоя, дошедшая до пайплайна.
 *
 * Обычно отмену приносит не она, а обрыв самой долгой команды: signal убивает
 * группу процессов, и наверх летит рядовое `Command aborted: …`. Этот класс
 * нужен для ОДНОГО случая — точки невозврата: отмена уже запрошена, но ни одна
 * команда её не увидела (например, пришла между шагами). Тогда пайплайн бросает
 * её сам, ровно перед активацией, — см. markUncancellable ниже.
 */
class DeployCancelledError extends Error {
  constructor() {
    super('Деплой отменён');
    this.name = 'DeployCancelledError';
  }
}

/**
 * Cache locations for whichever package manager the repo uses.
 *
 * Package managers put their caches and logs under the invoking user's HOME. On
 * the panel's own host that HOME is the install directory, which the hardened
 * unit mounts read-only, so `npm install` died with ENOENT trying to mkdir
 * ~/.npm before it fetched a single package. Pointing every cache at the
 * project's shared/ directory takes HOME out of the picture: it is writable on
 * a local and a remote target alike, and the cache survives between deploys
 * instead of being rebuilt from scratch each time.
 */
export function buildCacheEnv(sharedCache: string): Record<string, string> {
  // The one cache root that survives releases — paths.sharedCache, defined
  // once in projectPaths (framework-cache.ts hangs off the same root).
  const cache = sharedCache;
  const home = `${cache}/home`;
  return {
    // Домашний каталог сборки. Учётка fd-<project> заводится с
    // --no-create-home, поэтому её домашнего каталога из /etc/passwd просто нет,
    // и всякий инструмент, который туда пишет, падал с EACCES внутри чужого
    // кода — например Astro, при попытке создать ~/.config/astro для телеметрии.
    // Отдельный каталог в shared/ решает это и заодно переживает деплой.
    HOME: home,
    // Те же грабли, но по XDG: инструмент, читающий XDG_CONFIG_HOME, без него
    // уходит в $HOME/.config и упирается в то же самое.
    XDG_CACHE_HOME: cache,
    XDG_CONFIG_HOME: `${home}/.config`,
    XDG_DATA_HOME: `${home}/.local/share`,
    XDG_STATE_HOME: `${home}/.local/state`,
    npm_config_cache: `${cache}/npm`,
    YARN_CACHE_FOLDER: `${cache}/yarn`,
    PNPM_HOME: `${cache}/pnpm`,
    npm_config_store_dir: `${cache}/pnpm-store`,
    // Сборка неинтерактивна, а corepack по умолчанию — нет. Bootstrap сервера
    // активирует `pnpm@latest` (scripts/bootstrap-server.sh), но репозиторий
    // имеет полное право пинить свою версию полем `packageManager` в
    // package.json — и тогда corepack-шим хочет скачать именно её, а перед
    // скачиванием СПРАШИВАЕТ подтверждения у tty. В сборке tty нет, и вместо
    // честного отказа получается тишина до таймаута шага. Ноль здесь означает
    // «качай молча», а не «не качай»: пин версии в чужом репозитории —
    // нормальное требование, и сборка обязана выполнять его сама.
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    // Телеметрия на сборочном сервере не нужна никому: это сетевые обращения из
    // недоверенного кода и запись в домашний каталог во время сборки. Астро
    // споткнулось именно на ней. DO_NOT_TRACK — общая договорённость, остальные
    // переменные для тех, кто её не соблюдает.
    DO_NOT_TRACK: '1',
    ASTRO_TELEMETRY_DISABLED: '1',
    NEXT_TELEMETRY_DISABLED: '1',
    GATSBY_TELEMETRY_DISABLED: '1',
  };
}
export const HEALTH_RETRIES = 5;
/**
 * Пауза перед каждой следующей попыткой, с нарастанием вместо плоских 2 секунд.
 *
 * Сумма ожидания та же (7.5с против 8с), но приложение, поднявшееся за
 * полсекунды — обычный случай для SSR-сайта на прогретом хосте, — раньше всё
 * равно ждало полные 2 секунды до второй попытки. Хвост оставлен длинным: у
 * медленного старта запас не уменьшился.
 */
const HEALTH_INTERVALS_MS = [500, 1_000, 2_000, 4_000];

export interface PipelineDeps {
  db: DbClient;
  resolvePrivateKey: PrivateKeyResolver;
  /**
   * Decrypted env vars for a project scope (null serviceId = shared-only; Task 8
   * wires real serviceIds). `buildExposed` is the owner's explicit opt-in to put
   * a NON-prefixed key into the build environment (see buildExposedEnv); it is
   * optional here so a caller that predates the column still type-checks.
   */
  getEnvVars: (
    projectId: string,
    serviceId: string | null,
  ) => Array<{ key: string; value: string; buildExposed?: boolean }>;
  /**
   * Clone credential for ONE repo — a plain token string handed straight to
   * `git.ts`'s `ensureSource({ pat })`, which already hardcodes the
   * `x-access-token` username for both PAT and GitHub App tokens alike (the
   * credential-FILE mechanic in git.ts is untouched by this — see its
   * top-of-file comment). Async and keyed by `repoUrl` (task П3 follow-up,
   * ROADMAP §4.1): resolving a GitHub App installation token is a JWT mint +
   * REST round-trip, so this can no longer be the old synchronous, repo-blind
   * `getPat()`. The one real implementation
   * (`server/src/queue/worker-bootstrap.ts`) wraps
   * `GithubAppCredentialProvider.resolveRepoCredentials`, which already
   * fails safe to the stored PAT (`settings.github_pat`) on ANY App-side
   * problem — configured-but-not-installed, repo outside the installation,
   * network/JWT failure — so this function itself never needs its own
   * fallback logic; it either resolves a usable token or `undefined`.
   */
  getRepoCredentials: (repoUrl: string) => Promise<string | undefined>;
  onEvent: (projectId: string, event: SSEEvent) => void;
}

function now(): string {
  return new Date().toISOString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * HTTP-healthcheck web-сервиса после рестарта юнита.
 *
 * §3.47/#20 — **первый промах не ошибка и в лог не идёт.** Первая попытка
 * стреляет сразу после `systemctl restart`, а systemd возвращает управление,
 * когда процесс ЗАПУЩЕН, а не когда он забиндил порт: между этими двумя
 * событиями лежит инициализация приложения, и промах там — норма. Лог КАЖДОГО
 * успешного node-деплоя из-за этого открывался строкой «Health check attempt
 * 1/5 failed», и владелец шёл искать поломку в успешном деплое.
 *
 * Что сделано вместо «дать сервису фору паузой»: паузу пришлось бы платить
 * КАЖДОМУ деплою, включая те, где сервис отвечает мгновенно, — а тайминги
 * шагов здесь общие с e2e-бюджетами. Поэтому тайминги и число попыток не
 * тронуты, изменилось только то, что платформа считает достойным строки в
 * логе: первая попытка молчит, вторая и дальше — прежний текст и прежняя
 * нумерация; успех после первой попытки подтверждается одной спокойной
 * строкой, чтобы «failed» в логе никогда не оставался без развязки.
 *
 * Экспортируется ради `__tests__/web-healthcheck.test.ts` — та же схема, что у
 * `workerHealthCheck` рядом.
 */
export async function webHealthCheck(
  executor: Executor,
  port: number,
  path: string,
  onLog: (l: string) => void,
): Promise<boolean> {
  // Quote the whole URL — `path` comes from frostdeploy.json and must never be
  // interpreted by the shell (AUDIT T0.2). `&`, `$(...)` etc. stay literal.
  const url = shellQuote(`http://127.0.0.1:${port}${path}`);
  for (let i = 0; i < HEALTH_RETRIES; i++) {
    const result = await executor.execShell(`curl -sf -o /dev/null -m 5 ${url}`, {
      allowNonZero: true,
      timeout: 10_000,
    });
    if (result.exitCode === 0) {
      if (i > 0) onLog(`Health check passed on attempt ${i + 1}/${HEALTH_RETRIES}`);
      return true;
    }
    if (i > 0) onLog(`Health check attempt ${i + 1}/${HEALTH_RETRIES} failed`);
    if (i < HEALTH_RETRIES - 1) await sleep(HEALTH_INTERVALS_MS[i]!);
  }
  return false;
}

/** Overridable for tests (FD_WORKER_SETTLE_MS) — read lazily so tests that set
 * the env var after this module has already loaded still take effect.
 *
 * 10s, not less: a worker that dies during module IMPORT looks active/running
 * to systemd for as long as the import takes — aiogram's imports take ~7s on
 * a small VPS, so a 4s settle declared a bot healthy that had never survived
 * startup (Les-Mubles, 2026-08-12: NameError при импорте прошёл healthcheck,
 * крашлуп начался сразу после деплоя). The settle must outlast a realistic
 * interpreter+imports window. */
function workerSettleMs(): number {
  return process.env.FD_WORKER_SETTLE_MS ? Number(process.env.FD_WORKER_SETTLE_MS) : 10_000;
}

/**
 * Worker services have no port/HTTP endpoint to poll — health is systemd
 * reporting the unit active/running AND NRestarts not having grown past the
 * baseline captured just before the restart (a crash loop keeps ActiveState
 * "active" between respawns, so ActiveState alone would miss it).
 */
export async function workerHealthCheck(
  executor: Executor,
  serviceName: string,
  baselineRestarts: number,
  onLog: (l: string) => void,
  settleMs = workerSettleMs(),
): Promise<boolean> {
  await sleep(settleMs);
  const p = await unitProps(executor, serviceName);
  const healthy =
    p.activeState === 'active' && p.subState === 'running' && p.nRestarts <= baselineRestarts;
  if (!healthy) {
    onLog(
      `Worker unhealthy: state=${p.activeState}/${p.subState} restarts=${p.nRestarts} (baseline ${baselineRestarts})`,
    );
  }
  return healthy;
}

/**
 * Extract LISTEN ports from `ss -tlnH` / `netstat -tln` output. Both put the
 * local address in the 4th whitespace-delimited column, as `addr:PORT` (Linux)
 * or `addr.PORT` (BSD netstat). Parsing that column — instead of a loose
 * global regex over the whole line — avoids matching digits from the peer
 * column or address octets (AUDIT T4.6).
 */
export function parseListeningPorts(output: string): Set<number> {
  const ports = new Set<number>();
  for (const line of output.split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    const local = cols[3]!;
    const m = local.match(/[:.](\d+)$/); // trailing :PORT or .PORT
    if (m) {
      const p = Number(m[1]);
      if (p > 0 && p < 65536) ports.add(p);
    }
  }
  return ports;
}

/**
 * Allocate a free port: not in the panel's DB for this server (services —
 * spec §6.3 — or, until the Phase 4 cleanup, projects, which still guards
 * rows that predate the services backfill), not already claimed within this
 * deploy job by `reserved` (a multi-service deploy loop allocates several
 * ports before any of them is persisted — the caller adds each returned
 * port to `reserved` before the next call; this function does not mutate
 * it), and not actually listened on by anything on the target (a server may
 * host services the panel doesn't know about — pre-existing daemons, etc.).
 */
export async function allocatePort(
  db: DbClient,
  serverId: string,
  executor: Executor,
  reserved: Set<number> = new Set(),
): Promise<number> {
  const server = db.select().from(servers).where(eq(servers.id, serverId)).get();
  if (!server) throw new Error('Server not found');

  const used = new Set(reserved);
  for (const r of db
    .select({ port: services.port })
    .from(services)
    .where(and(eq(services.serverId, serverId), isNotNull(services.port)))
    .all()) {
    used.add(r.port as number);
  }
  for (const r of db
    .select({ port: projects.port })
    .from(projects)
    .where(and(eq(projects.serverId, serverId), isNotNull(projects.port)))
    .all()) {
    used.add(r.port as number);
  }

  // Ports actually in LISTEN state on the target (best effort — if ss is
  // unavailable the DB check still applies)
  const result = await executor.execShell(`ss -tlnH 2>/dev/null || netstat -tln 2>/dev/null`, {
    allowNonZero: true,
    timeout: 15_000,
  });
  const listening = parseListeningPorts(result.stdout);

  for (let p = server.portRangeStart; p <= server.portRangeEnd; p++) {
    if (!used.has(p) && !listening.has(p)) return p;
  }
  throw new Error(
    `No free ports on server ${server.name} in range ${server.portRangeStart}-${server.portRangeEnd}`,
  );
}

/**
 * `rootDir` в каноническом виде: без пустых сегментов и `.`.
 *
 * Схемы (`rootDirSchema` в `packages/shared/src/config/frostdeploy-config.ts`,
 * `servicePatchableShape`/`safeRelPathSchema` в валидаторах панели) запрещают
 * `..` и ведущий слэш — но не запрещают хвостовой и не схлопывают двойной.
 * То есть `"apps/web"` и `"apps/web/"` это законные значения, указывающие на
 * ОДИН каталог. Пока appDir был просто путём для команд, разницы не было:
 * ядро всё равно схлопывает слэши. Теперь на СТРОКОВОМ равенстве appDir
 * держатся две гарантии сразу — пропуск `.env`-симлинка в общем каталоге и
 * дедупликация install (инвариант 17 карты пайплайна), — и разошедшиеся
 * строки вернули бы ровно ту тихую подмену окружения, ради которой всё это
 * делалось. Поэтому канонизация происходит ОДИН раз, в единственной точке
 * сборки appDir, а не при каждом сравнении.
 *
 * `..` намеренно не резолвится: схемы его не пропускают, а «умное» сложение
 * сегментов здесь могло бы СОЗДАТЬ выход из каталога релиза, которого во
 * входной строке не было.
 */
function normalizeRootDir(rootDir: string | null): string {
  if (!rootDir) return '';
  return rootDir
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
}

/** appDir = releaseDir (or its rootDir subdir for a monorepo service). */
export function serviceAppDir(dir: string, rootDir: string | null): string {
  const rel = normalizeRootDir(rootDir);
  return rel ? `${dir}/${rel}` : dir;
}

/**
 * Симлинк `shared/data` в каталог, ИЗ КОТОРОГО приложение реально работает (§8.7).
 *
 * Раньше `data` вешал `linkShared` (release.ts) — и только в КОРЕНЬ релиза, а
 * `WorkingDirectory` юнита — это `current/<rootDir>`. У монорепо это разные
 * каталоги: приложение,
 * пишущее в относительный `data/`, попадало ВНУТРЬ каталога релиза, следующий
 * деплой создавал новый каталог, и записи исчезали молча — без единой строки в
 * логе деплоя (живой случай: перенос FNO, `rootDir: "website"`, заявки в
 * `data/leads.jsonl`).
 *
 * Цель ссылки — ОДНА на проект (`projectPaths.sharedData`), поэтому общий
 * `appDir` у нескольких сервисов здесь не лотерея, в отличие от `.env`
 * (инвариант 17): все пишут одну и ту же ссылку на один и тот же каталог, и
 * `ln -sfn` идемпотентен. Данные проекта общие — сервису, которому нужен свой
 * угол, достаточно подкаталога.
 *
 * НАСТОЯЩИЙ `data/`, приехавший из репозитория, не трогается: `ln -sfn` его и
 * не смог бы перезаписать (каталог не удаляется unlink'ом) — команда просто
 * упала бы и уронила деплой на ровном месте. Репозиторий тут главнее
 * платформы, а владелец узнаёт об этом строкой в логе, а не тишиной.
 */
async function linkSharedData(
  executor: Executor,
  sharedData: string,
  dir: string,
  log: (line: string) => void,
): Promise<void> {
  const target = `${dir}/data`;
  const q = shellQuote(target);
  // Своя (или чужая) СТАРАЯ ссылка перелинковывается молча; реальный каталог
  // или файл — нет. `test -L` отделяет одно от другого.
  const occupied = await executor.execShell(`test -e ${q} && test ! -L ${q}`, {
    allowNonZero: true,
  });
  if (occupied.exitCode === 0) {
    log(
      `Симлинк shared/data не создан: ${target} уже существует в дереве релиза — ` +
        `это каталог самого репозитория, и платформа его не подменяет. ` +
        `Постоянное хранилище доступно по $FD_SHARED_DIR/data.`,
    );
    return;
  }
  await executor.execShell(`mkdir -p ${shellQuote(dir)} && ln -sfn ${shellQuote(sharedData)} ${q}`);
}

/**
 * Let the web server read a static service's docroot.
 *
 * Caddy runs under its own account; the deploy tree belongs to the panel, whose
 * unit sets UMask=0027 so the SQLite DB and the secrets it writes are never
 * world-readable (audit H-1). Every path the deploy creates inherits that umask
 * — the site included — so `caddy` could neither traverse the project directory
 * nor read index.html, and a perfectly deployed static site answered 403 with
 * nothing wrong in its own logs. Measured on the live host before this:
 * `sudo -u caddy test -r <release>/public/index.html` → EACCES.
 *
 * The docroot gets o+rX, its ancestors only o+X — traverse, not list. Those
 * bytes are handed to anyone who asks over HTTP anyway, so world-read on them
 * widens nothing; `shared/` (the .env, 0600) and `src/` keep the umask's
 * protection, which is what H-1 was actually about.
 *
 * Not the group route (chgrp the tree to `caddy`): applyProjectOwnership chgrps
 * the whole project tree to fd-<project> later in the very same deploy and would
 * silently undo it, and an owner host with a pre-existing foreign web server
 * does not necessarily run it as `caddy` at all. Mode bits for `other` survive
 * both.
 */
async function grantWebServerAccess(
  executor: Executor,
  baseDir: string,
  docroot: string,
): Promise<void> {
  const rel = docroot.startsWith(`${baseDir}/`) ? docroot.slice(baseDir.length + 1) : '';
  const ancestors = [baseDir];
  const pathComponents = [baseDir];
  let cur = baseDir;
  // Every directory between baseDir and the docroot needs +x or the walk down
  // stops before it ever reaches the files.
  for (const seg of rel.split('/').filter(Boolean).slice(0, -1)) {
    cur = `${cur}/${seg}`;
    ancestors.push(cur);
    pathComponents.push(cur);
  }
  pathComponents.push(docroot);

  // The build may create outputDir/assets.root as a symlink. chmod -R on that
  // path would then change permissions on an unrelated tree (including another
  // tenant or shared secrets).  Build isolation has already been reclaimed at
  // this point, so rejecting every symlink component closes the race as well as
  // the direct case. find -P is defence in depth for symlinks nested below the
  // public directory: publish their link, never traverse their target.
  const noSymlinks = pathComponents.map((path) => `test ! -L ${shellQuote(path)}`).join(' && ');
  const qDocroot = shellQuote(docroot);
  await executor.execShell(
    `${noSymlinks} && test -d ${qDocroot} && ` +
      `chmod o+X ${ancestors.map(shellQuote).join(' ')} && ` +
      `find -P ${qDocroot} -type d -exec chmod o+rx {} + && ` +
      `find -P ${qDocroot} -type f -exec chmod o+r {} +`,
  );
}

/**
 * Same treatment for the `assets.root` of a PROCESS service — the one part of
 * an SSR project's build output that Caddy serves off disk.
 *
 * Without this the generated `file_server` route is perfect and answers 403:
 * grantWebServerAccess has only ever been called for static services, and every
 * path a deploy creates inherits the panel's `UMask=0027`, so `other` has
 * neither `r` nor `x` on `dist/client`.
 *
 * Scoped strictly to the declared root, never to the whole release: an SSR
 * `dist/` also holds server-side code, and `chmod -R o+rX` on it would hand
 * every local account on the host a copy. The declared root holds exactly the
 * bytes that are already public over HTTP.
 *
 * A missing root fails the deploy rather than degrading quietly. It is caught
 * before activation, so the live site is untouched — and silently falling back
 * to "everything through Node with max-age=0" is precisely the behaviour the
 * owner turned this on to escape, with nothing in the log to say so.
 */
async function grantAssetAccess(
  executor: Executor,
  baseDir: string,
  appDir: string,
  assets: ResolvedAssets,
  logPrefix: string,
): Promise<void> {
  // The schema enforces this shape on the way in; re-checked here because the
  // value also travels through a DB column that a human can edit.
  validatePath(assets.root, 'assets.root');
  const dir = `${appDir}/${assets.root}`;
  const quoted = shellQuote(dir);
  const check = await executor.execShell(`test -d ${quoted} && [ -n "$(ls -A ${quoted})" ]`, {
    allowNonZero: true,
  });
  if (check.exitCode !== 0) {
    throw new Error(
      `${logPrefix}assets.root ${assets.root}/ is missing or empty — nothing to serve from disk`,
    );
  }
  await grantWebServerAccess(executor, baseDir, dir);
}

/**
 * Install one service's dependencies in `appDir`. Log lines are byte-identical
 * to the pre-multiservice single-service pipeline (the legacy path relies on
 * this for backward compatibility; the multi path passes a `[name] `-prefixing
 * onLog). python → venv+pip/uv/poetry; node/static → package-manager detect.
 */
/**
 * Что и чем ставить для одного сервиса. Считается ДО передачи дерева сборщику —
 * см. detectServiceInstall.
 */
interface ServiceInstall {
  kind: 'python' | 'node';
  pm: string;
  installCmd: string | null;
  /**
   * Слот кэша зависимостей (dep-store.ts), посчитанный ПАНЕЛЬЮ до изоляции.
   * null означает «кэш для этого сервиса неприменим»: нет lock-файла, менеджер
   * не поддержан, в lock-файле ссылки на локальные пакеты (lockFileIsCacheable)
   * или хранилище выключено. Тогда depInstallScript вернёт исходную команду
   * установки байт в байт.
   */
  slot: DepSlot | null;
}

/**
 * Определить пакетный менеджер и команду установки.
 *
 * Вызывается ДО setUpBuildIsolation, и это не стилистика. Определение —
 * чтение файлового дерева ГЛАЗАМИ ПАНЕЛИ (`executor.fileExists`), а
 * `--build-own` отдаёт каталог релиза сборщику как 0750 fd-<project>. С этого
 * момента панель в него не заглядывает: `package.json` «не существует»,
 * `detectInstallPlan` возвращает «ставить нечего», и деплой шёл дальше молча —
 * без node_modules. Падало потом, на первой же команде сборки, в совершенно
 * другом месте:
 *
 *   > tsx scripts/generate-content-schema.ts
 *   sh: 1: tsx: not found
 *
 * Худший вид ошибки: неверный ответ вместо отказа. Поэтому все чтения дерева
 * происходят, пока оно ещё принадлежит панели.
 */
async function detectServiceInstall(
  executor: Executor,
  service: ResolvedService,
  appDir: string,
  sharedCache: string,
  serviceName: string,
  /** Разовая починка кэша, оставшегося во владении сборщика от багованной
   *  версии (см. resolveDepSlot). null — чинить нечем, кэш просто выключится. */
  migrateStore: (() => Promise<void>) | null,
  onLog: (line: string) => void,
): Promise<ServiceInstall> {
  const plan = await detectServicePlan(executor, service, appDir);
  return {
    ...plan,
    slot: await resolveServiceSlot(executor, plan, {
      appDir,
      sharedCache,
      serviceName,
      migrateStore,
      onLog,
    }),
  };
}

/** Чем и как ставить — без слота кэша. См. detectServiceInstall о том, почему
 *  чтение дерева обязано случиться ДО setUpBuildIsolation. */
async function detectServicePlan(
  executor: Executor,
  service: ResolvedService,
  appDir: string,
): Promise<Omit<ServiceInstall, 'slot'> & { lockFile: string | null }> {
  const plan =
    service.runtime === 'python'
      ? await detectPythonInstall(executor, appDir, toPythonInstallPreference(service.install))
      : await detectInstallPlan(executor, appDir, toNodeInstallPreference(service.install));
  const kind = service.runtime === 'python' ? ('python' as const) : ('node' as const);
  return { kind, pm: plan.pm, installCmd: plan.installCmd, lockFile: plan.lockFile ?? null };
}

/**
 * Установка, которую уже сделал сосед, — та же самая установка.
 *
 * Сервисы монорепо имеют полное право жить в ОДНОМ каталоге приложения
 * (pnpm-workspace ставится только из корня: своих lock-файлов у `apps/*` нет,
 * а `workspace:^` в них увёл бы детект в `npm install`). Три сервиса давали
 * три подряд идущих `pnpm install --frozen-lockfile` в одном и том же
 * каталоге: второй и третий — почти no-op, но это минуты каждого деплоя и три
 * отдельных слота кэша под одинаковое дерево.
 *
 * Ключ — всё, от чего зависит установленное дерево: каталог, команда (в ней
 * флаги вроде `--ignore-scripts`, ровно как в ключе кэша зависимостей) и
 * рантайм (`.venv` против `node_modules`). Совпал только каталог — не
 * дубликат, и установка выполняется как раньше. `null` — ставить нечего,
 * дедуплицировать тоже.
 */
export function installDedupeKey(
  appDir: string,
  install: { kind: 'node' | 'python'; installCmd: string | null },
): string | null {
  if (!install.installCmd) return null;
  // Разделитель — NUL: его не бывает ни в команде, ни в пути, поэтому склеить
  // два разных ключа в один он не может (пробел в пути — мог бы).
  return `${install.kind}\u0000${install.installCmd}\u0000${appDir}`;
}

/**
 * Слот кэша зависимостей для одного плана установки.
 *
 * Отделён от `detectServicePlan` ровно ради дедупликации: сервисам, которые
 * получают зависимости от соседа, собственный слот не нужен и не должен
 * создаваться — иначе рядом с одним настоящим слотом появились бы пустые
 * корни `deps/<сервис>` под каждого.
 */
async function resolveServiceSlot(
  executor: Executor,
  plan: { kind: 'node' | 'python'; installCmd: string | null; lockFile: string | null },
  opts: {
    appDir: string;
    sharedCache: string;
    serviceName: string;
    migrateStore: (() => Promise<void>) | null;
    onLog: (line: string) => void;
  },
): Promise<DepSlot | null> {
  const { kind, installCmd, lockFile } = plan;
  const { appDir, sharedCache, serviceName, migrateStore, onLog } = opts;
  // Слот кэша считает панель и ровно здесь: чтение lock-файла (ключ, проверка
  // на ссылки к локальным пакетам) — это чтение дерева её глазами, а после
  // takeBuildOwnership дерево ей не принадлежит. И только зная путь слота
  // заранее, панель может вернуть его себе после сборки (finishDepSlot) —
  // без этого возврата слот остаётся 0750 fd-<project>, и рантайм сайта не
  // читает собственные зависимости по симлинку (инцидент 13.08.2026:
  // `Cannot find package 'piccolore'` на живом сайте).
  //
  // Отказ хранилища ВЫКЛЮЧАЕТ кэш, а не роняет деплой (инвариант 3 в
  // dep-store.ts): внутри всё идёт с allowNonZero, но транспортный отказ
  // executor'а (оборванный SSH) бросит и оттуда — а разведка происходит до
  // единого try/catch шага install, то есть исключение отсюда убило бы деплой,
  // который прекрасно прошёл бы вообще без кэша.
  if (!installCmd) return null;
  try {
    return await resolveDepSlot(executor, {
      sharedCache,
      serviceName,
      appDir,
      kind,
      installCmd,
      lockFile,
      migrateStore,
      onLog,
    });
  } catch {
    return null;
  }
}

async function installOneService(
  run: BuildRunner,
  install: ServiceInstall,
  appDir: string,
  buildEnv: Record<string, string>,
  sharedDir: string,
  onLog: (line: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (!install.installCmd) {
    onLog(install.kind === 'python' ? 'No python deps to install' : 'No dependencies to install');
    return;
  }
  onLog(
    install.kind === 'python' ? `Python manager: ${install.pm}` : `Package manager: ${install.pm}`,
  );
  // Слот уже посчитан панелью (detectServiceInstall) — здесь скрипт только
  // решает, что делать со слотом по уже известному пути.
  const script = depInstallScript(install.slot, {
    installCmd: install.installCmd,
    kind: install.kind,
    venvInstallCmd: install.kind === 'python' ? pipInstallCmd : undefined,
  });
  await run(script, {
    cwd: appDir,
    timeout: BUILD_TIMEOUT_MS,
    onLog,
    signal,
    env:
      install.kind === 'python' ? { ...buildEnv, ...pythonCacheEnv(sharedDir) } : { ...buildEnv },
  });
}

/**
 * Есть ли в `package.json` этого каталога скрипт `build`.
 *
 * `null` — «выяснить не удалось» (файла нет, не читается, не разбирается).
 * Три исхода, а не два, намеренно: на «не знаю» мы обязаны вести себя как
 * раньше и попытаться собрать, иначе непрочитанный файл молча отменял бы
 * сборку живому проекту.
 */
async function hasNpmBuildScript(executor: Executor, appDir: string): Promise<boolean | null> {
  try {
    const raw = await readRepoFile(executor, appDir, 'package.json');
    if (raw === null) return false;
    const pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
    return typeof pkg.scripts?.build === 'string' && pkg.scripts.build.length > 0;
  } catch {
    return null;
  }
}

/** Run one service's build command (or log the no-build case) — byte-identical logs to the legacy path. */
async function buildOneService(
  run: BuildRunner,
  service: ResolvedService,
  appDir: string,
  buildEnv: Record<string, string>,
  onLog: (line: string) => void,
  signal?: AbortSignal,
  executor?: Executor,
): Promise<void> {
  /**
   * MS-F2. Команду сборки мог не задавать никто — тогда это наше умолчание
   * `npm run build`, и проверить его есть по чему: репозиторий уже
   * выкачан и лежит в `appDir`.
   *
   * Живой прогон 2026-09-03: мультисервисная фикстура объявляла
   * `"build": { "install": "none" }` — то есть «зависимости не ставить», без
   * команды, — и получала `npm run build` сервису, у которого в
   * `package.json` нет ни одного скрипта. Деплой падал на
   * `npm error Missing script: "build"`. Через панель это вообще не
   * обходилось: `null` там означает не «сборки нет», а «возьми умолчание».
   *
   * Явную команду НЕ трогаем: она утверждение владельца, и если он ошибся —
   * деплой обязан упасть громко, а не тихо пропустить шаг.
   */
  if (service.buildCommand && service.buildCommandIsDefault && executor) {
    const hasScript = await hasNpmBuildScript(executor, appDir);
    if (hasScript === false) {
      onLog(
        'No build step: package.json has no "build" script (the command was our default, not your config)',
      );
      return;
    }
  }
  if (service.buildCommand) {
    // node_modules/.bin on PATH so configs can call CLIs directly
    // ("astro build") the way Vercel/Netlify build commands do
    await run(`export PATH="$PWD/node_modules/.bin:$PATH"; ${service.buildCommand}`, {
      cwd: appDir,
      timeout: BUILD_TIMEOUT_MS,
      onLog,
      signal,
      env: { ...buildEnv, NODE_ENV: 'production' },
    });
  } else {
    onLog('No build step (build.command = null)');
  }
}

/**
 * How a build step actually gets executed.
 *
 * Two implementations, chosen once per deploy: straight through the executor as
 * the panel user (the legacy path), or dropped to the project's own unprivileged
 * user via the root helper. The install/build functions do not care which — this
 * indirection is what keeps the choice in ONE place instead of at every call
 * site, where a missed one would silently keep the old privileges.
 */
export type BuildRunner = (
  script: string,
  opts: {
    cwd: string;
    env?: Record<string, string>;
    timeout?: number;
    onLog?: (line: string) => void;
    /**
     * Deploy cancellation, honoured up to the activation point. Install and
     * build are where a deploy spends minutes, so they are exactly what a
     * cancel has to be able to kill; both runners below forward it to the
     * executor, which kills the whole process group.
     */
    signal?: AbortSignal;
  },
) => Promise<void>;

/**
 * The fallback runner: same user as the panel, but with a scrubbed environment.
 *
 * Used when the target has no fd-run-build (a host whose harden-host.sh predates
 * it) or when the project has no per-site user. `cleanEnv` at least keeps
 * ENCRYPTION_KEY out of the build; the filesystem is still reachable, which is
 * exactly what the isolated runner fixes.
 */
function panelUserRunner(executor: Executor): BuildRunner {
  return (script, opts) => executor.execShell(script, { ...opts, cleanEnv: true }).then(() => {});
}

function isolatedRunner(executor: Executor, user: string): BuildRunner {
  return (script, opts) => runAsBuildUser(executor, user, script, opts);
}

/**
 * Re-exported from `@fd/shared/constants/build-exposed.ts` — the single
 * source of truth for the build-exposed prefix list (it was duplicated here
 * and in ui/src/components/env-var-editor.tsx, and the UI copy decides both
 * the badges and whether the «в сборку» checkbox even exists for a key — a
 * drift would silently desync what the panel promises from what the build
 * actually gets). Kept as a re-export so existing importers of
 * `BUILD_EXPOSED_PREFIXES` from this module keep working.
 *
 * Values under these prefixes are public by construction — the build output
 * publishes them — so making them visible to the build discloses nothing new.
 * Everything else stays out of the build environment unless the owner ticks
 * `buildExposed` on that one variable: it is argv to sudo (build-user.ts:148),
 * i.e. visible in `ps` to every account on the host, and it is executed
 * alongside every transitive dependency of the project (build-user.ts:6).
 *
 * NOT keyed off `isSecret` — that column drives the panel's show/hide eye
 * (ui/src/components/env-var-editor.tsx:64), not a security classification.
 */
export { BUILD_EXPOSED_PREFIXES };

/**
 * Filter env vars down to the ones the build is allowed to see. Two ways in:
 *
 * 1. the key carries a framework-public prefix. The match is case-sensitive and
 *    anchored at the start of the key: `PUBLIC_X` passes, `MY_PUBLIC_X` does not
 *    (it is not a framework-recognised public prefix and would leak a
 *    possibly-secret value into the build). See §4.2/§4.3 of
 *    docs/superpowers/plans/2026-08-09-build-time-env-owner-pipeline.md.
 * 2. `buildExposed === true` — the owner ticked the box in the panel for a
 *    NON-prefixed key (an API base a build script reads by its own name, a
 *    feature flag). This is an explicit, per-variable opt-in: the UI warns that
 *    the value becomes argv to sudo (build-user.ts:148), i.e. readable in `ps`
 *    by every account on the host. Never infer it — no heuristic sets this flag.
 *
 * Note the asymmetry with log redaction (see the `redact` builder in
 * handleDeployJob): prefixed values are dropped from the redactor because the
 * bundle publishes them anyway, but a buildExposed-flagged value STAYS masked in
 * the deploy log. Reaching the build is not the same claim as being public.
 */
export function buildExposedEnv(
  vars: ReadonlyArray<{ key: string; value: string; buildExposed?: boolean }>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { key, value, buildExposed } of vars) {
    if (buildExposed === true || isBuildExposed(key)) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * The build environment for one service: the shared `base` (CI/NO_COLOR + build
 * cache) plus the service's build-time vars. Precedence mirrors renderServiceEnv
 * — file defaults fill in first, panel (DB) vars win — so the value baked into
 * the bundle matches the value written to shared/.env.
 *
 * Both sources pass through buildExposedEnv, which admits a var on a public
 * PREFIX or on the DB row's `buildExposed` opt-in. So the only way a
 * non-prefixed value lands here is an owner ticking that box in the panel,
 * where the UI warns what it means: this environment is argv to sudo
 * (build-user.ts:148), readable in `ps` by every account on the host, and it is
 * handed to every transitive dependency of the project. File vars carry no
 * flag (see below) — a repo can never opt its own keys in.
 */
function buildEnvForService(
  base: Record<string, string>,
  deps: PipelineDeps,
  projectId: string,
  serviceId: string | null,
  fileEnv: Record<string, string>,
  frameworkCacheDir: string,
): Record<string, string> {
  // No `buildExposed` on file vars by construction: the flag is a panel
  // checkbox on a DB row, and frostdeploy.json is the repo's own (untrusted)
  // file — a repo must not be able to opt its own keys into the build env.
  // Only the prefix rule applies to these.
  const fileVars = Object.entries(fileEnv).map(([key, value]) => ({ key, value }));
  return {
    ...base,
    // Escape hatch for frameworks whose cache path we have not special-cased
    // (framework-cache.ts): a project can point its own cacheDir here with a
    // one-liner. Per service, like the symlinked caches — two services must
    // never share one cache dir. NOT in BUILD_EXPOSED_PREFIXES, so a
    // client-configured env var can never override it.
    FD_BUILD_CACHE_DIR: frameworkCacheDir,
    ...buildExposedEnv(fileVars),
    ...buildExposedEnv(deps.getEnvVars(projectId, serviceId)),
  };
}

/**
 * Порты сервисов проекта как переменные окружения — то, что сосед по
 * репозиторию иначе узнать не может.
 *
 * Порт web-сервису выделяет платформа (`allocatePort`) и хранит в
 * `services.port`; приложение видит СВОЙ порт через `Environment=PORT=` в
 * юните. А вот порт СОСЕДА до этого не приезжал никуда: в env-файл сервиса
 * идут только переменные панели и `run.env` из frostdeploy.json. Для монорепо,
 * где фронтенд проксирует на локальный бэкенд (первый такой проект на
 * платформе — InstaSlider: `web` → `api` по `127.0.0.1:<порт api>`), это был
 * тупик: задеплой, подсмотри выданный порт в панели, впиши руками — и так
 * после каждой перевыдачи порта.
 *
 * Формат имени: `FD_SVC_<ИМЯ>_PORT`, имя в верхнем регистре, дефисы в
 * подчёркивания (`api-v2` → `FD_SVC_API_V2_PORT`) — имя сервиса разрешает
 * дефис (`^[a-z0-9][a-z0-9-]*$`), имя переменной окружения — нет. Префикс
 * `FD_` уже принадлежит платформе (`FD_BUILD_CACHE_DIR`), так что соглашение
 * не новое.
 *
 * Сервис без порта (любой `worker`) в набор не попадает вовсе: пустое значение
 * читалось бы как «порт есть, просто не знаю какой».
 */
export function servicePortEnvVars(
  list: ReadonlyArray<{ name: string; port: number | null }>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { name, port } of list) {
    if (port === null || port === undefined) continue;
    out[`FD_SVC_${name.toUpperCase().replaceAll('-', '_')}_PORT`] = String(port);
  }
  return out;
}

/**
 * Весь платформенный слой рантайм-окружения — одной функцией, чтобы ветки
 * пайплайна не могли разъехаться по его составу.
 *
 * `FD_SHARED_DIR` — абсолютный путь к каталогу проекта, который ПЕРЕЖИВАЕТ
 * релизы (`shared/`). До него у приложения не было ни одного честного способа
 * узнать, куда писать: каталог релиза меняется на каждом деплое, а
 * `shared/data` приезжал симлинком только в корень релиза — при `rootDir`
 * приложение до него просто не доставало (§8.7). Обходились переменной вида
 * `LEAD_DATA_DIR=../data`, то есть требовали от автора сайта знать внутреннее
 * устройство релизов — ровно то знание, которое платформа обязана прятать.
 * Значение — `shared/`, а не `shared/data`: приложению, которому мало
 * `data/`, нужен корень (там же живут кэши), а `.env` внутри защищён режимом
 * 0600 и учётной записью, а не незнанием пути.
 *
 * Обе ветки пайплайна получают этот слой ОДИНАКОВО. Инвариант 7
 * (байт-идентичность legacy) на состав платформенного слоя не
 * распространяется — общеплатформенные добавления в обе ветки он разрешает
 * прямо: расходиться ветки не имеют права, а `FD_SHARED_DIR` нужен как раз
 * одиночному проекту с `rootDir` (FNO). Отличие от `FD_SVC_<ИМЯ>_PORT`
 * (инвариант 18, только multi) именно в этом: соседей у единственного сервиса
 * нет, а `shared/` есть у каждого проекта.
 */
export function platformEnvVars(
  sharedDir: string,
  list: ReadonlyArray<{ name: string; port: number | null }> = [],
): Record<string, string> {
  return { FD_SHARED_DIR: sharedDir, ...servicePortEnvVars(list) };
}

/**
 * Render one service's env vars: db vars (shared ∪ own for `serviceId`) plus
 * non-secret file defaults that don't collide with a db key. File vars first,
 * then db vars — same order the single-service pipeline always used.
 *
 * `platformVars` — самый низкий слой: то, что платформа знает сама
 * (`servicePortEnvVars`). Итоговый порядок — `platform < fileEnv < dbVars`:
 * значение из панели или из `run.env` с тем же именем обязано побеждать, иначе
 * платформа отбирала бы у владельца право переопределить собственную догадку.
 * Ключ, занятый более сильным слоем, в файл вторым разом не пишется: дубликат
 * означал бы, что победитель зависит от того, кто читает файл (systemd берёт
 * последнюю строку, часть dotenv-парсеров — первую).
 */
export function serviceEnvVars(
  deps: PipelineDeps,
  projectId: string,
  serviceId: string | null,
  fileEnv: Record<string, string>,
  platformVars: Record<string, string> = {},
): Array<{ key: string; value: string }> {
  const dbVars = deps.getEnvVars(projectId, serviceId);
  const fileVars = Object.entries(fileEnv)
    .filter(([key]) => !dbVars.some((v) => v.key === key))
    .map(([key, value]) => ({ key, value }));
  const taken = new Set([...dbVars.map((v) => v.key), ...Object.keys(fileEnv)]);
  const platform = Object.entries(platformVars)
    .filter(([key]) => !taken.has(key))
    .map(([key, value]) => ({ key, value }));
  return [...platform, ...fileVars, ...dbVars];
}

export function renderServiceEnv(
  deps: PipelineDeps,
  projectId: string,
  serviceId: string | null,
  fileEnv: Record<string, string>,
  platformVars: Record<string, string> = {},
): { content: string; count: number } {
  const vars = serviceEnvVars(deps, projectId, serviceId, fileEnv, platformVars);
  return { content: renderEnvFile(vars), count: vars.length };
}

/**
 * То же окружение, но картой — для команды, которую пайплайн запускает САМ
 * (шаг `migrate`), а не отдаёт systemd через `EnvironmentFile`.
 *
 * Список строится тем же `serviceEnvVars`, что и содержимое
 * `shared/env/<сервис>.env`, и это обязательное условие, а не удобство:
 * разъедутся — миграция пойдёт с окружением, отличным от того, с которым через
 * секунду стартует сервис, и отлаживать «у меня мигрировало, а приложение не
 * видит таблиц» будет нечем.
 *
 * Порядок списка — `platform < fileEnv < dbVars`, то есть последний выигрывает;
 * `Object.fromEntries` даёт ровно ту же семантику «последний побеждает», что и
 * dotenv/`EnvironmentFile` при повторе ключа.
 */
export function serviceEnvMap(
  deps: PipelineDeps,
  projectId: string,
  serviceId: string | null,
  fileEnv: Record<string, string>,
  platformVars: Record<string, string> = {},
): Record<string, string> {
  return Object.fromEntries(
    serviceEnvVars(deps, projectId, serviceId, fileEnv, platformVars).map((v) => [v.key, v.value]),
  );
}

/** Map a drizzle `services` row to the drizzle-independent shape resolveServices consumes. */
function toServiceRowLike(row: typeof services.$inferSelect): ServiceRowLike {
  return {
    id: row.id,
    name: row.name,
    runtime: row.runtime,
    role: row.role,
    rootDir: row.rootDir,
    buildCmd: row.buildCmd,
    install: row.install,
    outputDir: row.outputDir,
    startCmd: row.startCmd,
    healthcheckPath: row.healthcheckPath,
    port: row.port,
    serviceName: row.serviceName,
    domain: row.domain,
    memMax: row.memMax,
    cpuQuota: row.cpuQuota,
    limitNofile: row.limitNofile,
    extraPath: row.extraPath,
    nodeVersion: row.nodeVersion,
    pythonVersion: row.pythonVersion,
    assets: parseStoredAssets(row.staticAssets),
  };
}

/**
 * Primary service for the projects-row mirror (D-P2-4/D-P2-5): первый
 * маршрутизируемый сервис (`runtime=static` или `role=web`) в порядке
 * разрешения. Порядок ФАЙЛОВЫЙ: в multi-режиме `resolved.services` идёт ровно
 * так, как `services[]` записан в `frostdeploy.json`, а строки БД читаются
 * `serviceResolveOrder` (`sort_order` — слепок того же файлового порядка).
 * Фолбэк на первый сервис оставлен для проекта из одних воркеров, чтобы
 * `projects.kind`/`port` зеркалили хоть что-то.
 *
 * Само правило живёт в одном месте на весь продукт — `pickPrimaryOf` в
 * @fd/shared, та же функция под `pickPrimaryService` в caddy-service.ts. Здесь
 * только сужение до непустого списка: `resolveServices` возвращает минимум
 * одну запись в любом режиме. Экспортируется ради теста согласованности трёх
 * спрашивающих (`server/src/services/__tests__/primary-service.test.ts`).
 */
export function pickPrimary(list: ResolvedService[]): ResolvedService {
  return pickPrimaryOf(list)!;
}

/**
 * The V2 deploy pipeline. Runs as the 'deploy' job handler.
 *
 * Key invariants:
 * - the live release is NEVER touched during build (atomic release model);
 * - failure before activation leaves the site untouched;
 * - failure after activation auto-rolls the symlink back;
 * - kind=static creates no unit, allocates no port, and health-checks files.
 */
export async function handleDeployJob(deps: PipelineDeps, job: Job): Promise<void> {
  const { db } = deps;
  const payload = JSON.parse(job.payload) as DeployJobPayload;
  if (!job.projectId) throw new Error('deploy job has no projectId');

  const project = db.select().from(projects).where(eq(projects.id, job.projectId)).get();
  if (!project) throw new Error(`Project ${job.projectId} not found`);
  const server = db.select().from(servers).where(eq(servers.id, project.serverId)).get();
  if (!server) throw new Error(`Server ${project.serverId} not found`);

  // Guest servers take a completely separate, minimal path: build on the
  // control plane and rsync into the foreign docroot — no unit, no Caddy, no
  // system writes (doc/V2-PLAN.md §13.3). This branch is layer 2 of the
  // guest safety model (the owner code below is never reached for guests).
  // Guest mode retired 2026-08-13 — branch kept for existing rows; do not extend.
  if (server.profile === 'guest') {
    return handleGuestDeployJob(deps, job);
  }

  const start = Date.now();
  let seq = 0;
  /**
   * §3.9 — КАЖДОЕ событие этого деплоя уезжает на шину со своим
   * `deploymentId`, и проставляется он ровно здесь, одной строкой на обе
   * ветки пайплайна.
   *
   * Почему централизованно, а не по местам эмитов: точек эмита в файле
   * десятки (`step`, `emitStep`, `onLog`, `fail`, отмена, терминальные
   * complete/error), они разложены по обеим веткам, и любая забытая вернула
   * бы ровно ту гонку, ради которой это делается — консоль очередного деплоя
   * закрывается на терминальном событии соседнего (`tailUntilTerminal` в
   * `server/src/routes/deploys.ts`). Заодно это не трогает инвариант 7:
   * добавка одинакова для обеих веток по построению и в `deployment_logs`
   * не попадает вовсе — шина и журнал деплоя это разные каналы.
   */
  const emit = (event: SSEEvent) =>
    deps.onEvent(project.id, { deploymentId: payload.deploymentId, ...event });
  // `service` tags the event with the service name (D-P3-4) — ONLY ever
  // passed by the multi branch's per-service loop (below); the legacy branch
  // never passes it, so a legacy deploy stays byte-identical (no `service`
  // key on any event at all, not even `service: undefined` — the spread is
  // empty rather than always present-but-undefined).
  // Value-based masking for this deploy's own secrets, upgraded once the env
  // vars are loaded (see `dbVars` below). `redactSecrets` in spawn/
  // appendDeployLog already handles token-shaped strings; this catches secrets
  // with no recognisable prefix (a DATABASE_URL password, an opaque API key)
  // that a build step might echo (AUDIT Zone B/C LOW).
  // Armed with the project-scoped secrets up front. Service-scoped values are
  // written to a 0600 EnvironmentFile and are never placed in the build
  // process environment on this path (`buildEnv` carries only CI/NO_COLOR and
  // the build cache vars), so the exposure that motivated value-masking does
  // not apply to them; token-shaped strings are still caught by redactSecrets.
  //
  // BUILD_EXPOSED_PREFIXES keys are deliberately EXCLUDED from the mask: their
  // values are compiled into the client bundle by construction, so the log has
  // nothing left to protect — while masking them actively broke the one thing
  // the log is for. A wrong Metrika/analytics id under PUBLIC_* rendered as
  // `***` in the deploy log, so an owner could not verify from the log which id
  // was actually baked in (the case that motivated this).
  // A `buildExposed`-flagged NON-prefixed value stays masked: the flag says the
  // build may read it, not that the world may. Conservative on purpose.
  const redact: (text: string) => string = redactValues(
    deps
      .getEnvVars(project.id, null)
      .filter((v) => !BUILD_EXPOSED_PREFIXES.some((prefix) => v.key.startsWith(prefix)))
      .map((v) => v.value),
  );
  const onLog = (line: string, service?: string) => {
    const safe = redact(line);
    appendDeployLog(db, payload.deploymentId, ++seq, safe);
    emit({ type: 'log', message: safe, timestamp: now(), ...(service ? { service } : {}) });
  };
  /**
   * Длительности шагов. Раньше они существовали только в SSE («done in 12.3s») и
   * умирали вместе с открытой вкладкой: в `deployment_logs` уходила лишь строка
   * `==> Building release`, а колонки времени в таблице нет вовсе. Разложить
   * задним числом деплой на 4 минуты было нечем — оставалось гадать. Теперь
   * каждый деплой профилирует сам себя, и это остаётся в БД.
   */
  const stepTimings: Array<[string, number]> = [];
  /** Имя шага, на котором деплой встал — его называет строка `Timings:`. */
  let failedStepName: string | null = null;
  const step = async (name: string, label: string, fn: () => Promise<void>) => {
    const t = Date.now();
    emit({
      type: 'step',
      step: name as never,
      status: 'running',
      message: `${label}...`,
      timestamp: now(),
    });
    onLog(`==> ${label}`);
    try {
      await fn();
    } catch (err) {
      // Длительность УПАВШЕГО шага записывается тоже — и это не косметика.
      //
      // Строка `Timings:` — единственное место, где шаги названы по ИМЕНАМ:
      // в `deployment_logs` от шага остаётся безымянный маркер `==> <подпись>`,
      // и восстановление истории в панели (`ui/src/lib/deploy-steps.ts`)
      // сопоставляет маркеры со списком шагов ПОЗИЦИОННО. Условный шаг
      // (`migrate` эмитится не у всех проектов) ломает это сопоставление, если
      // его нет в `Timings:` — полоса сдвигается на один шаг, и деплой,
      // упавший на миграции, в истории выглядит упавшим на `restart`. То есть
      // ровно там, где владельцу важнее всего правда: миграция прошла или нет,
      // осталась ли схема впереди кода.
      //
      // Успех от отказа при этом по-прежнему отличим: строки `<== <подпись>:
      // Xs` у упавшего шага нет, и событие `step` приходит без `success`.
      stepTimings.push([name, Date.now() - t]);
      failedStepName ??= name;
      throw err;
    }
    const ms = Date.now() - t;
    stepTimings.push([name, ms]);
    onLog(`<== ${label}: ${(ms / 1000).toFixed(1)}s`);
    emit({
      type: 'step',
      step: name as never,
      status: 'success',
      message: `${label} done in ${(ms / 1000).toFixed(1)}s`,
      timestamp: now(),
    });
  };
  /**
   * Одна греппабельная строка на деплой — с неё начинается любой разбор
   * «почему долго». И она же — ЕДИНСТВЕННОЕ место в `deployment_logs`, где
   * шаги названы по именам: маркеры `==> <подпись>` анонимны, а события «шаг
   * завершён» живут только в SSE и до БД не доезжают.
   *
   * Поэтому здесь же называется шаг, на котором деплой встал. Без этого
   * восстановление истории в панели (`ui/src/lib/deploy-steps.ts`) вынуждено
   * гадать по количеству маркеров, а с появлением УСЛОВНОГО шага (`migrate`
   * эмитится не у всех проектов) счёт перестал сходиться: деплой, упавший на
   * миграции, выглядел упавшим на соседнем шаге. Ровно там, где владельцу
   * важнее всего правда: прошла ли миграция и не осталась ли схема впереди
   * кода.
   */
  const logTimingSummary = () => {
    if (stepTimings.length === 0) return;
    const total = stepTimings.reduce((sum, [, ms]) => sum + ms, 0);
    onLog(
      `Timings: ${stepTimings.map(([n, ms]) => `${n} ${(ms / 1000).toFixed(1)}s`).join(', ')} ` +
        `(total ${(total / 1000).toFixed(1)}s)` +
        (failedStepName ? `, failed on ${failedStepName}` : ''),
    );
  };
  // Per-service step event — multi mode only (D-P3-4). The named steps above
  // (`step()`) cover the whole batch of services in one running/success pair;
  // this adds a second, service-tagged running/success pair around one
  // service's slice of that same named step, so the UI can show grouped
  // per-service progress alongside the project-level strip.
  const serviceStepStart = new Map<string, number>();
  const emitStep = (
    name: string,
    status: 'running' | 'success',
    message: string,
    service: string,
  ) => {
    // Длительность считается на паре running/success одного и того же
    // (шаг, сервис) — этого достаточно, чтобы увидеть, какой именно сервис
    // съедает шаг: «install 3 минуты» и «install: сайт 8с, бот 170с» — разные
    // по полезности факты.
    const key = `${name}:${service}`;
    let suffix = '';
    if (status === 'running') {
      serviceStepStart.set(key, Date.now());
    } else {
      const started = serviceStepStart.get(key);
      if (started !== undefined) {
        const secs = ((Date.now() - started) / 1000).toFixed(1);
        serviceStepStart.delete(key);
        suffix = ` (${secs}s)`;
        onLog(`[${service}] ${name}: ${secs}s`, service);
      }
    }
    emit({
      type: 'step',
      step: name as never,
      status,
      message: `${message}${suffix}`,
      timestamp: now(),
      service,
    });
  };

  const fail = (message: string) => {
    // Тайминги нужны и на отказе — «упало на build через 3 минуты» и «упало на
    // build через 8 секунд» разбираются по-разному.
    logTimingSummary();
    /**
     * DEP-F4. Та же строка, что уходит в лог через `onLog`, обязана пройти то
     * же маскирование — иначе оно просто обходится стороной.
     *
     * `redact` здесь не про токены по форме (их ловит `redactSecrets` в
     * spawn/appendDeployLog), а про маскирование ПО ЗНАЧЕНИЯМ переменных
     * проекта — заведено ровно для секретов без узнаваемого префикса, которые
     * сборка может напечатать. Живой прогон 2026-09-03: сборка упала строкой
     * `node: --this-flag-does-not-exist is not allowed in NODE_OPTIONS`; в
     * логе значение стало `***`, а в `deployments.error` осталось целиком —
     * и осталось бы там навсегда, будь на его месте пароль базы.
     */
    const safeMessage = redact(message);
    db.update(deployments)
      .set({
        status: 'failed',
        error: safeMessage,
        durationMs: Date.now() - start,
        finishedAt: now(),
      })
      .where(eq(deployments.id, payload.deploymentId))
      .run();
    db.update(projects)
      .set({ status: 'error', updatedAt: now() })
      .where(eq(projects.id, project.id))
      .run();
    // Та же замаскированная строка и в шину: подписчик SSE — тот же читатель.
    emit({ type: 'error', error: safeMessage, timestamp: now() });
  };

  // Build-skip: same SHA, not forced — but ONLY when the project is actually
  // healthy (status 'active'). If it's in 'error'/'stopped'/'created', a
  // re-deploy of the same SHA is the natural recovery action, so we must NOT
  // short-circuit it to a fake success (AUDIT T2.10).
  //
  // ...and only when the env vars have not moved since the live build. A
  // PUBLIC_* value is COMPILED INTO the bundle, so changing it changes the
  // output of the very same SHA; skipping there answered "already deployed" to
  // an owner whose site still served the old value, with no way to tell from
  // the UI. Same-SHA + changed env is exactly the case that needs a rebuild.
  if (project.currentSha === payload.sha && !payload.force && project.status === 'active') {
    if (envChangedSinceLastSuccess(db, project.id, project.envUpdatedAt)) {
      onLog('Env variables changed since the last deploy — rebuilding same SHA');
    } else if (servicesChangedSinceLastSuccess(db, project.id)) {
      /**
       * MS-F7. Третий вопрос, которого здесь не задавали: не поехал ли СОСТАВ
       * сервисов. Владелец добавляет сервис в интерфейсе, жмёт «Деплой» — SHA
       * тот же, переменные те же, и деплой отвечал зелёным `success` за 0 мс.
       * Юнита нет, env-файла нет, процесса нет; отличить это от очень быстрой
       * сборки в панели нечем. Ровно тот же урок, что DEP-F16 преподал про
       * переменные: пропуск законен только когда живое состояние И ЕСТЬ
       * желаемое.
       */
      onLog('Services changed since the last deploy — rebuilding same SHA');
    } else {
      /**
       * DEP-F3. Объяснение обязано остаться в БД, а не только в живом потоке.
       *
       * Раньше строка «Already deployed» уезжала одним лишь `emit`, и деплой
       * сохранялся как `success` с ПУСТЫМ логом, нулевой длительностью и
       * `startedAt = null`. Тот, кто в этот момент не смотрел на консоль,
       * получал успех без единого слова внутри — неотличимый от очень быстрой
       * сборки. Ровно тот же урок уже записан выше над `stepTimings`:
       * «существовали только в SSE и умирали вместе с открытой вкладкой».
       * Соседняя ветка этого же `if` всегда делала правильно (`onLog` про
       * изменившийся env) — расходились две ветки одного условия.
       *
       * `startedAt` проставляем тоже: строка, завершившаяся ни разу не
       * начавшись, читается как сбой записи, а не как осознанный пропуск.
       */
      onLog('Already deployed — skipping build');
      db.update(deployments)
        .set({ status: 'success', durationMs: 0, startedAt: now(), finishedAt: now() })
        .where(eq(deployments.id, payload.deploymentId))
        .run();
      emit({ type: 'complete', message: 'Already deployed — skipping build', timestamp: now() });
      return;
    }
  }

  // Predeploy snapshot (stage 4, task 4 — see backup-deploy-lock.ts for the
  // full ruling on why this runs inline rather than as a queued job). Placed
  // AFTER the build-skip return above (a skipped "already deployed" deploy
  // touches nothing, so there is nothing to protect) and BEFORE anything
  // below that starts changing this project's data. No-op when the server
  // has no backup configured; a snapshot failure here is only logged — it
  // must never block the deploy (spec principle 4).
  await runPredeploySnapshot(deps, server, project.id, onLog);

  db.update(deployments)
    .set({ status: 'building', startedAt: now() })
    .where(eq(deployments.id, payload.deploymentId))
    .run();
  db.update(projects)
    .set({ status: 'deploying', updatedAt: now() })
    .where(eq(projects.id, project.id))
    .run();
  emit({
    type: 'status',
    status: 'building',
    message: `Deploy started on ${server.name}`,
    timestamp: now(),
  });

  const timeoutGuard = setTimeout(() => {
    /* the job lease sweep is the backstop; this logs visibility */
    onLog(`WARNING: deploy exceeded ${DEPLOY_TIMEOUT_MS / 1000}s`);
  }, DEPLOY_TIMEOUT_MS);

  // Всё это объявлено СНАРУЖИ try, потому что нужно внешнему catch: отменённый
  // деплой обязан убрать за собой недостроенный каталог релиза, а сделать это
  // можно только тем же executor'ом, что его и создал.
  let cleanupExecutor: Executor | null = null;
  let releaseDir = '';
  // Строки services, СОЗДАННЫЕ этим деплоем (ensureServiceRow вставил их прямо
  // сейчас). У них нет ни юнита, ни релиза — на откате и на отмене им нельзя
  // отдавать статус «как было», потому что «как было» их просто не было.
  const createdServiceIds = new Set<string>();

  // Регистрация — последняя строка перед try, и это не стилистика: всё, что
  // стоит между ней и try, выполняется БЕЗ защиты finally. Упади там что
  // угодно (SQLITE_BUSY на db.update выше), запись осталась бы в реестре
  // навсегда, и «отмена» отвечала бы «принято» на давно мёртвый деплой.
  // Внутрь try её тоже не убрать: тогда её результат был бы не виден finally.
  const cancelSignal = registerDeploy(payload.deploymentId);

  try {
    const executor = await getExecutor(server, deps.resolvePrivateKey);
    cleanupExecutor = executor;
    const paths = projectPaths(project.baseDir);
    const relName = releaseName(payload.sha);
    let previousRelease: string | null = null;
    let activated = false;

    await step('fetch', 'Fetching source', async () => {
      await ensureLayout(executor, paths);
      await ensureSource(executor, {
        repoUrl: project.repoUrl,
        srcDir: paths.src,
        pat: await deps.getRepoCredentials(project.repoUrl),
        onLog,
        signal: cancelSignal,
      });
    });

    await step('checkout', `Checking out ${payload.sha.slice(0, 7)}`, async () => {
      await checkoutSha(executor, paths.src, payload.sha, { signal: cancelSignal });
    });

    // frostdeploy.json (repo root) — file wins over DB settings
    // rename-frozen: this filename lives in every client's own repository. Read
    // a different name and each existing project silently loses its build/run
    // config on the next deploy — services, env, rootDir all fall back to DB.
    const rawConfig = await readRepoFile(executor, paths.src, 'frostdeploy.json');
    const fileConfig = rawConfig ? parseFrostdeployConfig(rawConfig) : null;
    if (fileConfig) onLog('Applied frostdeploy.json from repo');

    // The services this project already has, IN RESOLVE ORDER — resolveServices
    // merges the file over these (multi) or takes identity fields from the
    // first row (legacy). A legacy project migrated by the backfill has exactly
    // one 'app' row; a fresh test project may have none (the pipeline creates
    // it below). Defaults still come from the projects row so legacy resolution
    // is byte-identical to the pre-multiservice pipeline.
    //
    // Порядок — общий `serviceResolveOrder` (packages/db/src/schema/services.ts),
    // тот же самый, что у `listServices` и `collectServerSites`: сначала
    // `sort_order` (позиция в `services[]` файла, её пишет `ensureServiceRow`
    // ниже на каждом деплое), затем прежний `createdAt`, `rowid`. До правки
    // здесь стоял только `createdAt`, и порядок строк БД мог разойтись с
    // порядком файла — при DB-ведомом мультисервисе (файл молчит о топологии)
    // это выбирало не тот сервис как первичный, а у Caddy — не тот порт под
    // платформенным адресом. Тайбрейк `rowid` по-прежнему обязателен: у
    // `createdAt` разрешение 1 секунда, сервисы одного деплоя делят метку, и
    // без него SQLite волен вернуть их в порядке индекса (по имени).
    // Teardown при этом от порядка не зависит вовсе — он бывает только на пути
    // с явными `services[]` (final-review I-1).
    const dbServiceRows = db
      .select()
      .from(services)
      .where(eq(services.projectId, project.id))
      .orderBy(...serviceResolveOrder)
      .all();
    const dbRowById = new Map(dbServiceRows.map((r) => [r.id, r]));
    const defaults: ProjectDeployDefaults = {
      kind: project.kind,
      buildCmd: project.buildCmd,
      startCmd: project.startCmd,
      outputDir: project.outputDir,
      rootDir: project.rootDir,
      runtime: project.appRuntime,
      role: project.role,
    };
    const resolved = resolveServices(
      { name: project.name, defaults },
      dbServiceRows.map(toServiceRowLike),
      fileConfig,
    );
    const multi = resolved.mode === 'multi';

    // CI=true silences npm/yarn progress spinners (we run under a pty)
    const buildEnv = { CI: 'true', NO_COLOR: '1', ...buildCacheEnv(paths.sharedCache) };

    /**
     * Who runs `npm install` and `npm run build`.
     *
     * The build user is derived per project and used even when the project has
     * no RUNTIME user: a static site never starts a process, so runtime
     * isolation does not apply to it — but its build still executes every
     * dependency in the tree, which is the exposure that matters.
     *
     * `buildOwner` stays null when the target cannot isolate (a host whose
     * harden-host.sh predates fd-run-build). Deploys must keep working there, so
     * the fallback is the old behaviour with a scrubbed environment — and it is
     * logged, because a hardening that quietly stops applying is worse than one
     * that was never added.
     */
    let buildOwner: string | null = null;
    let run: BuildRunner = panelUserRunner(executor);
    const setUpBuildIsolation = async (releaseDir: string): Promise<void> => {
      const user = project.unixUser ?? deriveUnixUser(project.name);
      if (!buildIsolationNeeded(resolved.services)) {
        onLog('Nothing to install or build — skipping build isolation');
        return;
      }
      if (!(await buildIsolationAvailable(executor))) {
        onLog(
          `⚠ Build isolation unavailable on ${server.name} (no fd-run-build) — ` +
            `building as the panel user. Re-run harden-host.sh on this host.`,
        );
        return;
      }
      try {
        await ensureProjectUser(executor, user);
      } catch (err) {
        // Same policy as the missing-helper branch above, for the same reason:
        // a hardening that cannot be applied must degrade loudly, not take the
        // deploy down. The failure that forced this was environmental and
        // total — under ProtectSystem=strict /etc is read-only inside the
        // panel's namespace, so `useradd` could never succeed and EVERY deploy
        // on the panel's own host died at "Installing dependencies" (see
        // scripts/fd-create-user, which is where that is actually fixed). A
        // host still running the old helper must keep deploying.
        onLog(
          `⚠ Build isolation unavailable on ${server.name} (cannot create ${user}: ` +
            `${err instanceof Error ? err.message : String(err)}) — building as the ` +
            `panel user. Re-run harden-host.sh on this host.`,
        );
        return;
      }
      // Доступ к shared/ — ДО первой команды сборки, а не на шаге restart.
      //
      // Кэши пакетных менеджеров живут в shared/.cache (см. buildCacheEnv:
      // HOME у сервиса read-only, поэтому ~/.npm не годится). Сам shared —
      // 0750 frostdeploy:frostdeploy, и сборщик не мог туда даже войти:
      //
      //   npm error code EACCES
      //   npm error syscall stat .../shared/.cache/npm/_cacache/...
      //
      // Совет npm про «root-owned files» здесь ни при чём: stat через
      // недоступного родителя возвращает EACCES, и npm печатает свою дежурную
      // подсказку. Каталога кэша при этом не существовало вовсе.
      //
      // applyProjectOwnership делает ровно то, что нужно (группа проекта на всё
      // дерево, g+rX на код, g+rwX на shared), но вызывался только на шаге
      // restart — то есть ПОСЛЕ сборки — и только для проектов с unixUser, а
      // статическим сайтам его не доставалось никогда. Вызов идемпотентен,
      // поздний оставлен на месте.
      await applyProjectOwnership(executor, user, paths.base, paths.shared);
      // buildOwner выставляется ДО передачи владения, а не после.
      //
      // `chown -R` не атомарен: если он упадёт на середине дерева (симлинк в
      // никуда, ошибка ввода-вывода), часть каталога релиза уже принадлежит
      // сборщику, а панель об этом не знает и возврат не делает. Дальше —
      // ровно та же беда, что и в finishBuildIsolation: чужой подкаталог не
      // удалить, уборка релизов ломается насовсем. Лишний холостой
      // --build-reclaim стоит дешевле неудаляемого дерева.
      buildOwner = user;
      await takeBuildOwnership(executor, user, releaseDir);
      run = isolatedRunner(executor, user);
      onLog(`Build runs as ${user} (no access to panel secrets)`);
    };
    /**
     * Hand the release directory back. MUST run even when the build threw: a
     * tree left owned by the build user cannot be pruned, so one failed deploy
     * would poison every later one.
     */
    const finishBuildIsolation = async (releaseDir: string): Promise<void> => {
      if (!buildOwner) return;
      const user = buildOwner;
      buildOwner = null;
      run = panelUserRunner(executor);
      try {
        await releaseBuildOwnership(executor, user, releaseDir);
      } catch (err) {
        onLog(`⚠ Could not return ${releaseDir} to the panel: ${String(err)}`);
      }
    };

    /**
     * Guaranteed build-kill on cancellation (task П2, ROADMAP §3.10).
     *
     * MUST be called BEFORE finishDepSlots/finishBuildIsolation, at every
     * abort-reachable call site — not from inside finishBuildIsolation
     * itself (review finding F3, first cut of this feature). finishDepSlots
     * does `--build-reclaim` (chown -R) on the dependency-cache slot the
     * instant the abort path reaches it, but for a stdin-fed build
     * (runAsBuildUser, no `-tt`) the REMOTE process does not die just
     * because the local ssh client did — see killBuildProcesses's doc
     * comment in build-user.ts. Reclaiming the slot (or the release dir)
     * while the build might STILL be writing into it (Astro's
     * data-store.json, framework caches) races an ownership handoff
     * against a live writer — exactly the poisoned-slot hazard invariant
     * 10 in pipeline.md exists to prevent. Calling this first, before
     * either handoff, makes the kill happen while the panel does not own
     * anything yet, so there is nothing to race.
     *
     * Gated on `cancelSignal.reason === CANCEL_REASON_USER`, not merely
     * `cancelSignal.aborted` (review finding F1b): the SAME signal also
     * gets aborted when `registerDeploy` supersedes a stale handler —
     * `cancelSignal.aborted` there means "a fresh handler now owns this
     * deploymentId", not "the user asked to stop THIS build". Killing on
     * supersession would tear down a build a fresh handler may still rely
     * on. See cancel-registry.ts's CANCEL_REASON_* doc comment.
     */
    const killBuildIfCancelled = async (): Promise<void> => {
      if (buildOwner && cancelSignal.aborted && cancelSignal.reason === CANCEL_REASON_USER) {
        await killBuildProcesses(executor, buildOwner, { onLog });
      }
    };

    /**
     * Слоты кэша зависимостей этого деплоя — по одному на сервис, кладутся сюда
     * в момент resolveDepSlot (и попадание, и промах: при промахе слот создаёт
     * сборщик, при попадании его мог создать предыдущий деплой).
     */
    /**
     * Разовая починка серверов, где успела отработать багованная версия кэша:
     * там `shared/.cache/deps` создал сборщик, и он лежит 0750 fd-<project>.
     * Панель в него не входит, поэтому кэш ломается бесшумно и сайт падает
     * второй раз — подробности у `resolveDepSlot`, который это и вызывает.
     *
     * Возвращается ВЕСЬ `shared/.cache`, а не `deps`: `--build-reclaim` выводит
     * будущего владельца из РОДИТЕЛЯ, а родитель `.cache` — это `shared`,
     * который принадлежит панели. Родитель же `deps` принадлежит сборщику, и
     * возврат по `deps` вернул бы каталог ему самому.
     *
     * Одна попытка на деплой: если она не удалась, кэш выключается, и повторять
     * её для каждого следующего сервиса — только шуметь в лог.
     */
    let depStoreMigrationTried = false;
    const migrateDepStore = async (): Promise<void> => {
      if (depStoreMigrationTried) {
        throw new Error('the dependency cache handback already failed earlier in this deploy');
      }
      depStoreMigrationTried = true;
      const user = project.unixUser ?? deriveUnixUser(project.name);
      await releaseBuildOwnership(executor, user, paths.sharedCache);
    };

    const depSlots: DepSlot[] = [];
    const trackDepSlot = (install: ServiceInstall): ServiceInstall => {
      if (install.slot) depSlots.push(install.slot);
      return install;
    };
    /**
     * Вернуть слоты панели — тем же `--build-reclaim`, которым возвращается
     * каталог релиза. Без этого слот остаётся 0750 fd-<project>, а юнит сайта
     * работает от другого пользователя (у проекта без unixUser — от
     * frostdeploy) и не может прочитать зависимости по симлинку: так лёг живой
     * сайт 13.08.2026.
     *
     * ЗВАТЬ ДО finishBuildIsolation: она обнуляет buildOwner, а он и есть тот,
     * у кого слот надо отобрать. buildOwner === null — изоляции не было, слотом
     * и так владеет панель, возвращать нечего.
     *
     * Идемпотентна: список очищается до обработки, поэтому повторный вызов
     * (упавший install → catch, затем общий finally выше по стеку) ничего не
     * делает.
     *
     * НИКОГДА не бросает. Вызывается перед finishBuildIsolation, и исключение
     * отсюда (оборванный SSH — тогда бросит даже команда с allowNonZero) стоило
     * бы дорого дважды: каталог релиза не вернулся бы панели и остался 0750
     * fd-<project> — ровно то отравление проекта насовсем, ради которого этот
     * try и заводился, — а в catch шага install подменило бы собой настоящую
     * причину падения деплоя. Кэш не имеет права уронить деплой (инвариант 3
     * в dep-store.ts).
     */
    const finishDepSlots = async (): Promise<void> => {
      if (depSlots.length === 0) return;
      const slots = depSlots.splice(0, depSlots.length);
      const owner = buildOwner;
      const reclaim = owner
        ? (slotPath: string) => releaseBuildOwnership(executor, owner, slotPath)
        : null;
      try {
        for (const slot of slots) {
          await finishDepSlot(executor, slot, { reclaim, onLog });
        }
      } catch (err) {
        onLog(`⚠ Could not finish the dependency cache: ${String(err)}`);
      }
    };

    // Ensure a `services` row exists for a resolved service and reflects the
    // file's resolved shape (source of truth going forward — Caddy/Task 9 and
    // the UI read these rows). `create` inserts; `keep` syncs everything except
    // the port (managed by the alloc/release logic). Returns the row id.
    //
    // `sortOrder` — позиция сервиса в разрешённом списке, то есть в `services[]`
    // файла. Пишется на КАЖДОМ деплое, как и все остальные поля: файл авторитетен,
    // колонка — его слепок для тех, кто файла не видит (Caddy рендерит конфиг из
    // строк БД). Именно поэтому колонка не становится третьим источником правды:
    // переставили сервисы в файле — следующий деплой перенумеровал строки.
    const ensureServiceRow = (service: ResolvedService, sortOrder: number): string => {
      const fields = {
        // §3.51, хвост дефекта A2. Имя пишется на КАЖДОМ деплое, как и всё
        // остальное в этом наборе: файл авторитетен, строка — его слепок.
        // Раньше колонка не писалась вовсе, и до §9.7 разойтись с файлом не
        // могла — строка находилась ИМЕННО по имени. Усыновление собственной
        // строки проекта (`resolveServices`: строка `app` переиспользуется под
        // первую запись файла, названную `web`) эту связь разорвало: юнит,
        // порт и env оставались верными, а панель показывала `app`.
        //
        // Коллизии с `unique(project_id, name)` здесь быть не может, и это
        // не везение: под ЧУЖИМ именем строка переиспользуется только через
        // усыновление, а его условие — «строки с таким именем в проекте нет»
        // (`!dbByName.has(firstEntry.name)`). Все остальные `keep`-строки
        // найдены по своему же имени и переписываются в него же.
        name: service.name,
        sortOrder,
        runtime: service.runtime,
        role: service.role,
        rootDir: service.rootDir,
        /**
         * Умолчание в строку НЕ записывается (MS-F11).
         *
         * `service.buildCommand` — уже разрешённое значение, и для сервиса, у
         * которого команды нет ни в файле, ни в строке, оно равно нашему
         * умолчанию `npm run build`. Записав его сюда, деплой превращал
         * СВОЮ ЖЕ догадку в явный выбор владельца: на следующем разрешении
         * `dbRow.buildCmd` уже не `null`, поэтому `buildCommandIsDefault`
         * становится `false` — и защита MS-F2 («не запускать умолчание, если
         * скрипта `build` в пакете нет») обходится стороной.
         *
         * Дефект был отложенным и потому незаметным: ПЕРВЫЙ деплой проходил
         * правильно («No build step: package.json has no "build" script»), а
         * падал второй — тот, где сборка реально запускается. Поймано на MS-7
         * (2026-09-05): смена ветки у `ms3-file` дала первую за долгое время
         * настоящую сборку, и она упала на `npm error Missing script:
         * "build"` — при том что ни файл, ни строка команды не объявляли.
         *
         * `null` здесь не теряет информации: `resolveKeptDbRow` и
         * `resolveServices` выводят из него ровно то же умолчание, что и
         * раньше, — но выводят КАК умолчание, чем оно и является.
         */
        buildCmd: service.buildCommandIsDefault ? null : service.buildCommand,
        install: service.install,
        outputDir: service.outputDir,
        startCmd: service.startCommand,
        healthcheckPath: service.healthcheckPath,
        serviceName: service.serviceName,
        domain: service.domain,
        memMax: service.memMax,
        cpuQuota: service.cpuQuota,
        limitNofile: service.limitNofile,
        extraPath: service.extraPath,
        nodeVersion: service.nodeVersion,
        pythonVersion: service.pythonVersion,
        // Written on every deploy, null included: dropping the `assets` block
        // from frostdeploy.json must actually take the route away, and the file
        // is what the resolver treats as authoritative for this field.
        staticAssets: service.assets ? JSON.stringify(service.assets) : null,
        status: 'deploying' as const,
        updatedAt: now(),
      };
      if (service.action === 'create' && !service.dbServiceId) {
        const inserted = db
          .insert(services)
          .values({
            projectId: project.id,
            serverId: project.serverId,
            port: null,
            // `name` приходит из `fields` — один и тот же источник у вставки и
            // у обновления, чтобы они не могли разъехаться.
            ...fields,
          })
          .returning({ id: services.id })
          .get();
        // Запоминается ЗДЕСЬ, на самой вставке, а не по service.action: только
        // тут точно известно, что строки до этого деплоя не существовало.
        createdServiceIds.add(inserted.id);
        return inserted.id;
      }
      db.update(services).set(fields).where(eq(services.id, service.dbServiceId!)).run();
      return service.dbServiceId!;
    };

    // Live view of every resolved service: its db row id, the release/current
    // app dirs, its previous runtime (for the process→static reconcile), and a
    // name-prefixing logger (multi only — legacy logs byte-identically).
    interface LiveService {
      service: ResolvedService;
      id: string;
      appDir: string;
      currentAppDir: string;
      oldRuntime: 'static' | 'node' | 'python' | null;
      /**
       * Корень кэша фреймворка ЭТОГО сервиса — и в симлинках
       * (`linkFrameworkCaches`), и в `FD_BUILD_CACHE_DIR` его сборки. Обычно
       * собственный, `framework/<имя>`; у сервиса, которому зависимости
       * поставил сосед по общему `appDir`, — корень СОСЕДА (см. шаг install).
       * Одно поле на оба потребителя именно затем, чтобы переменная и
       * фактический каталог не могли разойтись.
       */
      frameworkCache: string;
      log: (line: string) => void;
    }

    // Process units that existed BEFORE this deploy — the set rollbackAll
    // restarts on the previous release (captured now, before any teardown).
    // The appDir under `current` rides along so rollback can tell whether the
    // restored release actually CONTAINS the service before restarting it.
    const previousProcessServices = dbServiceRows
      .filter((r) => r.runtime !== 'static')
      .map((r) => ({
        serviceName: r.serviceName,
        currentAppDir: serviceAppDir(paths.current, r.rootDir),
      }));
    // Services created in THIS deploy — removed (unit + row) on rollback, since
    // they weren't part of the previous release.
    const createdServices: Array<{ serviceName: string; id: string }> = [];

    // Deferred services.port sync for the LEGACY surviving service. A multi→legacy
    // revert makes the surviving service adopt a port (via the project.port
    // mirror) that a soon-to-be-torn-down sibling row still holds — persisting it
    // up front would clash on UNIQUE(server_id, port). We stash the write here and
    // apply it AFTER runTeardown has deleted the sibling rows (below), so the port
    // is free by the time the surviving row claims it. Null in multi mode (each
    // service writes its own row inline, no forced-port collision).
    let survivingPortSync: { id: string; port: number | null } | null = null;

    // Deferred reconcile-teardown (review C1/I1) — used by BOTH modes. `resolved.
    // teardown` is the db service rows with no counterpart in the resolved set:
    // a service dropped from frostdeploy.json, or a legacy→multi migration's old
    // `app` row (multi mode), or the non-primary rows when a multi project reverts
    // to a legacy single-service config (legacy mode). Their live unit + db row
    // are left COMPLETELY UNTOUCHED until the deploy has succeeded through
    // activation AND every health check — only then does this run (just before
    // the shared proxy step, so a dropped web service's route disappears in the
    // same deploy).
    //
    // Why deferred rather than torn down up front (the C1 fix): removeUnit stops +
    // deletes the live unit immediately. Running it in the install step meant any
    // build/activate/health failure AFTER teardown left the removed unit gone for
    // good — a backfilled legacy project adopting `services:[{web}]` lost its live
    // fd-<project> unit the moment install started, so a later build failure took
    // the site down unrecoverably. Deferring past every rollback-triggering step
    // (a build failure aborts pre-activation; restart/health failures run the
    // rollback while the torn-down units are still fully intact) is a strictly
    // simpler invariant than re-installing torn-down units inside rollback: the
    // previous topology is never disturbed until success is certain, so rollback
    // needs no restoration logic for these units at all.
    //
    // Empty in pure-legacy resolution (`teardown` = [] when nothing is dropped)
    // → zero side effects and zero log lines, so the legacy path stays
    // byte-identical when there is nothing to tear down (I1 byte-compat).
    const runTeardown = async (): Promise<void> => {
      for (const row of resolved.teardown) {
        await removeUnit(executor, row.serviceName);
        /**
         * И env-файл сервиса — второй след, который снос обязан унести
         * (MS-F8, вторая половина).
         *
         * У сноса ДВА пути: удаление сервиса через панель
         * (`deleteService` в services/service-service.ts) и вот этот — сервис
         * исчез из `services[]` файла. Первый я починил на MS-6, второй
         * пропустил, и MS-7 показал результат: юнит снят, строка удалена, а
         * `shared/env/bot.env` лежит на месте — с правами группы проекта, то
         * есть видимый остальным его сервисам. Для воркера фикстуры это пара
         * служебных переменных, для настоящего сервиса — его секреты.
         *
         * Путь строится тем же `serviceEnvPath`, что и при записи: разойдись
         * они, снос удалял бы не тот файл или ничей.
         */
        await executor.exec('rm', ['-f', serviceEnvPath(paths, row.name)]);
        db.delete(services).where(eq(services.id, row.id)).run();
        onLog(`Removed service ${row.name}`);
      }
    };

    /**
     * Точка невозврата. Вызывается в ОБЕИХ ветках непосредственно перед шагом,
     * который переставляет симлинк `current`.
     *
     * Порядок двух строк — соглашение, зафиксированное ниже:
     *
     *   1) markUncancellable — с этого мгновения requestCancel отвечает «поздно»
     *      и signal больше никто не прервёт;
     *   2) проверка signal — отмена, успевшая до (1), обязана сработать, даже
     *      если её не увидела ни одна команда (пришла между шагами).
     *
     * Обе строки синхронные и идут подряд в одном потоке, так что «щели» между
     * ними нет ни при каком порядке — это соглашение, а не защита от гонки: в
     * таком порядке инвариант «после markUncancellable отмену уже не принимают,
     * а всё принятое до него обязательно сработает» читается прямо из кода.
     * Блокировок не нужно — один процесс, одна точка.
     *
     * Дальше signal никуда не передаётся (шаги от `env` его не получают), так
     * что после этой точки отмена физически ничего не может убить.
     */
    const pointOfNoReturn = (): void => {
      markUncancellable(payload.deploymentId);
      if (cancelSignal.aborted) throw new DeployCancelledError();
    };

    /**
     * Кто стоит в `User=` юнита — и разовая миграция проектов, заведённых до
     * QA F-22 (2026-08-29).
     *
     * ОДНА функция на обе ветки пайплайна: зовётся первой строкой шага
     * `restart` и там же выдаёт всё, что нужно этому пользователю для работы.
     * Инвариант 7 (байт-идентичность legacy) цел — обе ветки зовут её в одной
     * и той же точке и получают одни и те же лог-строки.
     *
     * ПОРЯДОК ИСТОЧНИКОВ:
     *   1. `projects.unix_user` — уже выданный персональный юзер. Прежнее
     *      поведение слово в слово, включая то, что отказ хелпера здесь роняет
     *      деплой: сайт УЖЕ работает от `fd-<project>`, и юнит, которому не
     *      раздали права на дерево, — это лежачий сайт. Падение происходит до
     *      `activateRelease`, поэтому живой релиз остаётся прежним.
     *   2. `projects.run_user` — явный выбор владельца. Мы его не
     *      переопределяем: колонка существует ровно для «работать вот от этого
     *      пользователя».
     *   3. вывод `fd-<project>` — МИГРАЦИЯ (см. ниже).
     *   4. `frostdeploy` — учётка панели, последний фолбэк.
     *
     * МИГРАЦИЯ. У проектов, созданных до F-22 на сервере с `is_local=1`,
     * `unix_user` пуст, и юнит поднимался от `frostdeploy` — то есть сайт читал
     * `/opt/frostdeploy/.env` и `data.db`. Переписать `User=` мало: сменив
     * пользователя, надо отдать ему дерево, `shared/` и слот кэша
     * зависимостей, иначе повторится живой отказ Les-Mubles 13.08.2026
     * (инвариант 10), когда рантайм перестал читать собственные зависимости.
     * Новых хелперов для этого не нужно — всё делает уже существующий
     * `applyProjectOwnership` (`fd-create-user --grant`):
     *
     *   chgrp -R fd-<project> <base>   — всё дерево проекта в группу сайта;
     *   chmod -R g+rX  <base>          — код читается;
     *   chmod -R g+rwX <shared>        — `shared/` пишется, а вместе с ним и
     *                                    `shared/.cache/deps/<service>/<key>`,
     *                                    куда смотрит симлинк `node_modules`
     *                                    живого релиза, и `shared/env/*.env`
     *                                    (панель пишет их 0600, шагом раньше).
     *
     * Порядок держится сам собой: `--grant` идёт в шаге `restart`, то есть
     * ПОСЛЕ `finishDepSlots` (слот к этому моменту уже возвращён панели с
     * группой `fd-<project>`) и ПОСЛЕ шага `env`. Ставить его раньше нельзя:
     * до конца сборки владельцем слота и каталога релиза является сборщик.
     *
     * ОТКАЗ МИГРАЦИИ — молча остаться на `frostdeploy` нельзя, а вот громко
     * можно, и полурабочего состояния это не оставляет: `User=` меняется
     * ТОЛЬКО после успешных `ensureProjectUser` + `applyProjectOwnership`, а
     * оба шага ничего не отнимают у `frostdeploy` — `chgrp` не трогает
     * владельца, `chmod g+…` только ДОБАВЛЯЕТ групповые биты. Поэтому даже
     * оборвавшийся на середине дерева `--grant` оставляет ровно то состояние,
     * в котором проект жил вчера, и следующий деплой попробует снова
     * (идемпотентно). Ронять здесь деплой было бы хуже: хост без
     * `fd-create-user` (харденинг старше панели) не смог бы задеплоить ни один
     * из своих уже живых сайтов — та же политика и по той же причине, что у
     * `setUpBuildIsolation`.
     *
     * `projects.unix_user` пишется в БД сразу после успеха: иначе удаление
     * проекта не снесёт учётку (`removeProjectUser` висит на этой колонке), а
     * панель на следующем деплое будет каждый раз гадать заново.
     */
    /**
     * Кто стоит в `User=` юнита — и кому выданы права на дерево проекта.
     *
     * МЕМОИЗИРОВАН с появлением шага `migrate`: раньше эта функция звалась
     * ровно один раз, из шага `restart`, и её побочный эффект
     * (`applyProjectOwnership`, он же `--grant`) был частью этого шага. Теперь
     * первым её зовёт `migrate` — миграции обязаны идти под той же учёткой,
     * под которой потом работает сервис, и читать дерево релиза до того, как
     * оно станет живым. Второй `--grant` подряд был бы холостым обходом всего
     * дерева проекта на каждом деплое (`chgrp -R` + два `chmod -R`), поэтому
     * результат первого вызова переиспользуется.
     *
     * Первый вызов решает и `needsUnit`: оба места считают его одинаково —
     * «есть ли у проекта хоть один процессный сервис».
     */
    let memoizedRunUser: string | null = null;
    const resolveRunUser = async (needsUnit: boolean): Promise<string> => {
      if (memoizedRunUser !== null) return memoizedRunUser;
      const user = await resolveRunUserUncached(needsUnit);
      memoizedRunUser = user;
      return user;
    };
    const resolveRunUserUncached = async (needsUnit: boolean): Promise<string> => {
      if (!needsUnit) return 'frostdeploy';
      const user = deriveUnixUser(project.name);
      if (project.unixUser && project.unixUser !== user) {
        throw new Error(
          `Проект привязан к неожиданной системной учётной записи ${project.unixUser}; ожидается ${user}`,
        );
      }
      if (project.runUser && project.runUser !== user) {
        throw new Error(
          `runUser=${project.runUser} больше не поддерживается: сервис проекта обязан работать как ${user}`,
        );
      }
      await ensureProjectUser(executor, user);
      await applyProjectOwnership(executor, user, paths.base, paths.shared);
      db.update(projects)
        .set({ unixUser: user, updatedAt: now() })
        .where(eq(projects.id, project.id))
        .run();
      onLog(`Сайт переведён на персонального пользователя ${user} (был frostdeploy, QA F-22)`);
      return user;
    };

    /**
     * Шаг миграций БД (пункт C3, дизайн —
     * `docs/superpowers/specs/2026-09-02-db-migrations-design.md`).
     *
     * ЧТО ЗДЕСЬ ВАЖНО, кроме самого запуска команды:
     *
     * 1. **Момент.** Вызывается сразу после `pointOfNoReturn()` и ДО активации
     *    релиза (в мультиветке активация живёт внутри шага `restart`, в
     *    legacy — в шаге `activate`). Провал миграции поэтому не трогает живой
     *    сайт: симлинк `current` ещё не переставлен, прежний релиз обслуживает.
     * 2. **Каталог.** Команда идёт в каталоге НОВОГО релиза, а не через
     *    `current`: схему приводит в соответствие тот код, который сейчас
     *    выкатывается, а не тот, который пока живёт.
     * 3. **Окружение.** Рантайм, не build: `serviceEnvMap` строит его тем же
     *    списком, что и `shared/env/<сервис>.env`. Иначе `DATABASE_URL`, до
     *    которого и нужна миграция, до неё бы просто не доехал — build-окружение
     *    отфильтровано `buildExposedEnv` и секретов не содержит.
     * 4. **Под кем.** Под той же учёткой, под которой потом работает сервис
     *    (`resolveRunUser`), через `runAsBuildUser` — значения переменных едут
     *    кадром по stdin и в argv не попадают (инвариант 6: argv видно в `ps`
     *    любому аккаунту хоста, и sudo пишет его в журнал).
     * 5. **Отмены нет.** `pointOfNoReturn()` уже пройден, `signal` в команду не
     *    передаётся: убитая на полпути миграция оставляет урон, которого откат
     *    релиза не лечит. Решение владельца, 2026-09-02.
     */
    const migratedServices: string[] = [];
    const runMigrations = async (
      targets: Array<{
        name: string;
        command: string;
        cwd: string;
        env: Record<string, string>;
        log: (line: string) => void;
        emit?: (status: 'running' | 'success', message: string) => void;
      }>,
      runUser: string,
    ): Promise<void> => {
      if (targets.length === 0) return;
      await step('migrate', 'Running database migrations', async () => {
        // Страховку под миграцией даёт предеплойный снимок: runPredeploySnapshot
        // снимает инстанс `sites`, а управляемые базы проекта живут именно в
        // его конфиге (PG_DATABASES). Когда бэкапов на сервере нет, страховки
        // нет тоже — и владелец обязан узнать это ДО, а не когда понадобится
        // восстановление.
        if (!isServerBackupConfigured(db, server.id)) {
          onLog(
            '⚠ Бэкапы на этом сервере не настроены — предеплойного снимка нет, ' +
              'и откатить неудачную миграцию будет нечем. Настройте бэкапы на странице сервера.',
          );
        }
        // Изолированный запуск возможен только под ПЕРСОНАЛЬНОЙ учёткой проекта
        // (`fd-<проект>`): `fd-run-build` осознанно отказывается запускать
        // что-либо от системного аккаунта, и `frostdeploy` — учётка самой
        // панели — тоже системный. Проект, пришпиленный к своему `runUser`, под
        // изоляцию не попадает по построению.
        // A migration is repository-controlled code with the full runtime
        // environment (including database credentials).  Falling back to the
        // panel account here is therefore not graceful degradation: it gives
        // one repository the panel's ENCRYPTION_KEY, database and fleet SSH
        // credentials. Builds may retain their legacy fallback for old hosts,
        // but migrations fail closed until a project account and fd-run-build
        // are both available.
        if (!isBuildUserName(runUser)) {
          throw new Error(
            `Миграции не запущены: проект работает под системной учётной записью ` +
              `${runUser}. Назначьте проекту персонального пользователя fd-* и повторите деплой.`,
          );
        }
        if (!(await buildIsolationAvailable(executor))) {
          throw new Error(
            `Миграции не запущены: на сервере нет fd-run-build. ` +
              `Обновите hardening хоста и повторите деплой.`,
          );
        }
        const run: BuildRunner = isolatedRunner(executor, runUser);

        for (const target of targets) {
          target.emit?.('running', 'Migrating...');
          target.log(`Миграции: ${target.command}`);
          try {
            await run(target.command, {
              cwd: target.cwd,
              env: target.env,
              timeout: BUILD_TIMEOUT_MS,
              onLog: target.log,
            });
          } catch (err) {
            throw new Error(
              `[${target.name}] Миграция не выполнена: ` +
                `${err instanceof Error ? err.message : String(err)}. ` +
                `Релиз НЕ активирован — сайт остался на прежнем. Учтите, что схема базы ` +
                `могла остаться изменённой частично: команда упала где-то в середине, и ` +
                `платформа не знает, где именно.`,
            );
          }
          migratedServices.push(target.name);
          target.log('Миграции применены');
          target.emit?.('success', 'Migrated');
        }
      });
    };

    /**
     * Строка, которую обязан увидеть владелец, когда деплой откатился ПОСЛЕ
     * успешной миграции: код вернулся на прежний релиз, а схема осталась новой.
     * Автоматизировать это нельзя — «отмигрировать назад» платформа не умеет и
     * уметь не должна, — поэтому единственная честная реакция громко сказать.
     */
    const warnSchemaAheadOfCode = (): void => {
      if (migratedServices.length === 0) return;
      onLog(
        `⚠ Откат вернул КОД на прежний релиз, но СХЕМА базы осталась мигрированной ` +
          `(${migratedServices.join(', ')}). Платформа не умеет отменять миграции. ` +
          `Если прежний код с новой схемой не работает — восстанавливайте базу из ` +
          `предеплойного снимка.`,
      );
    };

    // `nodeVersion` объявляется, но не исполняется (ROADMAP §9.5) — сказать об
    // этом обязана хотя бы одна строка в логе. Стоит ДО развилки веток
    // намеренно: одна функция, один вызов, одинаковые аргументы — единственный
    // способ не нарушить инвариант 7. Строка появляется только на РАСХОЖДЕНИИ,
    // и только если хоть один сервис версию объявил, поэтому обычный деплой
    // (и тот, что снимает `legacy-compat.e2e.test.ts`) не получает ни одной
    // новой строки и ни одной новой команды на чужом хосте.
    await warnNodeVersionMismatch(executor, resolved.services, onLog);

    if (multi) {
      // ── Multi-service loop (spec §6): one release, one swap, rollback-all ──
      const reserved = new Set<number>();
      const workerBaselines = new Map<string, number>();

      const liveServices: LiveService[] = resolved.services.map((service, index) => {
        const id = ensureServiceRow(service, index);
        if (service.action === 'create') {
          createdServices.push({ serviceName: service.serviceName, id });
        }
        return {
          service,
          id,
          appDir: serviceAppDir('', service.rootDir), // filled after createRelease
          currentAppDir: serviceAppDir(paths.current, service.rootDir),
          oldRuntime: service.dbServiceId
            ? (dbRowById.get(service.dbServiceId)?.runtime ?? null)
            : null,
          // Свой корень по умолчанию; шаг install может отдать сервису корень
          // соседа, если зависимости в общем каталоге ставил тот.
          frameworkCache: frameworkCacheRoot(paths.sharedCache, service.name),
          log: (line: string) => onLog(`[${service.name}] ${line}`, service.name),
        };
      });

      const rollbackAll = async (): Promise<boolean> => {
        if (!previousRelease || !activated) return false;
        onLog('Rolling back to previous release');
        warnSchemaAheadOfCode();
        await activateRelease(executor, paths, previousRelease);
        const restarted: string[] = [];
        for (const prev of previousProcessServices) {
          try {
            // A row can predate this deploy while its service was never part
            // of the restored release: rows survive deploys that fail before
            // activation, and an intervening deploy of an older commit can
            // rewrite the primary row without tearing the siblings down. For
            // such a service the restored release has no code to run — a
            // restart could only CHDIR-crash-loop every RestartSec, forever
            // (наблюдалось вживую: Les-Mubles, 2026-08-12). Restart only what
            // the restored release actually contains; stop the rest.
            const contained = await executor.execShell(
              `test -d ${shellQuote(prev.currentAppDir)}`,
              { allowNonZero: true },
            );
            if (contained.exitCode !== 0) {
              await stopUnit(executor, prev.serviceName);
              continue;
            }
            await restartUnit(executor, prev.serviceName);
            restarted.push(prev.serviceName);
          } catch {
            /* the previous unit may also fail; the deploy is failed regardless */
          }
        }
        // The directory check above is necessary but not sufficient: the row's
        // runtime can be out of sync with the restored release (failed deploys
        // rewrite rows), so a "previous" unit may point at a release that has
        // the directory but not the build it needs — and crash-loop forever
        // (Les-Mubles: app restarted on a static release, 94 respawns). Settle,
        // then stop anything that did not actually come back up.
        if (restarted.length > 0) {
          await sleep(workerSettleMs());
          for (const unit of restarted) {
            try {
              const p = await unitProps(executor, unit);
              if (p.activeState !== 'active' || p.subState !== 'running') {
                await stopUnit(executor, unit);
                onLog(
                  `Previous unit ${unit} failed to start (${p.activeState}/${p.subState}) — stopped`,
                );
              }
            } catch {
              /* verification is best-effort; the deploy is failed regardless */
            }
          }
        }
        // A service this deploy converted static→process got a unit installed
        // above, but the previous topology had NO unit for it — static is
        // served by Caddy straight from current/. Left running, it would serve
        // the dead release's code from a working directory the swap no longer
        // points at. Stop it; the unit and row stay for the next attempt.
        for (const ls of liveServices) {
          if (ls.service.runtime === 'static' || ls.oldRuntime !== 'static') continue;
          try {
            await stopUnit(executor, ls.service.serviceName);
          } catch {
            /* best-effort — the deploy is failed regardless */
          }
        }
        // Tear down services introduced by this (now-failed) deploy — they were
        // never in the previous release.
        for (const created of createdServices) {
          await removeUnit(executor, created.serviceName);
          db.delete(services).where(eq(services.id, created.id)).run();
        }
        // Services DROPPED by this deploy (resolved.teardown) need no restoration
        // here: their teardown is deferred until after activation + health checks
        // (runTeardown, below), which every rollback path runs before — so their
        // unit and row are still fully intact and the previous topology stands.
        onLog('Previous release restored');
        return true;
      };

      await step('install', 'Installing dependencies', async () => {
        previousRelease = await currentRelease(executor, paths);
        releaseDir = await createRelease(executor, paths, relName, onLog);
        for (const ls of liveServices) {
          ls.appDir = serviceAppDir(releaseDir, ls.service.rootDir);
        }

        // NOTE: reconcile-teardown of dropped services is deferred to
        // runTeardown() after activation + health checks (review C1) — until
        // then every torn-down service keeps its live unit and db row.

        // Разведка дерева — ПОКА оно принадлежит панели. После
        // setUpBuildIsolation панель в каталог релиза не заглядывает, и всякое
        // «а есть ли тут package.json» отвечает «нет». См. detectServiceInstall.
        const installPlans = new Map<string, ServiceInstall>();
        // Кто ставит зависимости за этот сервис: имя соседа по (каталог,
        // команда, рантайм) — см. installDedupeKey. Дубликат не идёт ни в
        // установку, ни за своим слотом кэша: дерево у них одно и то же.
        const installedBySibling = new Map<string, string>();
        const installOwners = new Map<string, { id: string; name: string; cache: string }>();
        for (const ls of liveServices) {
          const plan = await detectServicePlan(executor, ls.service, ls.appDir);
          const key = installDedupeKey(ls.appDir, plan);
          const owner = key === null ? undefined : installOwners.get(key);
          if (owner) {
            installPlans.set(ls.id, installPlans.get(owner.id)!);
            installedBySibling.set(ls.id, owner.name);
            // И кэш фреймворка — соседский. Симлинки внутри общего каталога
            // (`node_modules/.astro/assets`, `.next/cache`, …) физически ведут
            // в корень ВЛАДЕЛЬЦА — он их и создавал, — поэтому `FD_BUILD_CACHE_DIR`
            // сборки обязан указывать туда же. Иначе переменная обещала бы
            // проекту один каталог, а симлинки рядом вели бы в другой: две
            // половины одного кэша разъехались бы молча. Общий каталог у
            // сервисов означает и общее дерево исходников, так что довод
            // «два Astro-сервиса не должны делить кэш картинок»
            // (framework-cache.ts) здесь как раз не применим — это буквально
            // один и тот же каталог с одними и теми же картинками.
            ls.frameworkCache = owner.cache;
            continue;
          }
          installPlans.set(
            ls.id,
            trackDepSlot({
              ...plan,
              slot: await resolveServiceSlot(executor, plan, {
                appDir: ls.appDir,
                sharedCache: paths.sharedCache,
                serviceName: ls.service.name,
                migrateStore: migrateDepStore,
                onLog,
              }),
            }),
          );
          if (key !== null) {
            installOwners.set(key, {
              id: ls.id,
              name: ls.service.name,
              cache: ls.frameworkCache,
            });
          }
        }

        // Preflight ДО передачи дерева сборщику и до какой-либо работы: на
        // хосте без python3-venv pip-путь обречён, и лучше упасть здесь одной
        // человеческой строкой, чем сырым советом CPython из середины install
        // (спека 2026-08-12-frostdeploy-python-bootstrap-spec).
        if ([...installPlans.values()].some((p) => p.kind === 'python' && p.pm === 'pip')) {
          await assertVenvSupport(executor);
        }

        // Всё, что стоит за передачей владения, — под try: дерево обязано
        // вернуться панели на ЛЮБОМ отказе, а не только на отказе сборки.
        //
        // finally стоял лишь вокруг шага build, и дыра оказалась ровно там, где
        // деплой падает чаще всего. `npm ci` с несошедшимся lock-файлом бросает
        // исключение ЗДЕСЬ, на шаге install, — и каталог релиза оставался
        // 0750 fd-<project>. Панель в группе проекта не состоит, поэтому:
        //
        //   * `rm -rf` этого каталога отдаёт EACCES — и СЛЕДУЮЩИЙ деплой,
        //     полностью успешный и уже поднявший сайт, краснеет на своём
        //     последнем шаге «Pruning old releases»;
        //   * дальше так будет каждый раз: один упавший install отравляет
        //     проект насовсем.
        //
        // setUpBuildIsolation внутри try намеренно: takeBuildOwnership тоже
        // может упасть, уже успев отдать часть дерева (см. buildOwner там).
        try {
          await setUpBuildIsolation(releaseDir);

          for (const ls of liveServices) {
            emitStep('install', 'running', 'Installing dependencies...', ls.service.name);
            const installedBy = installedBySibling.get(ls.id);
            if (installedBy) {
              // Установку сделал сосед по каталогу — тем же менеджером, той же
              // командой, в тот же appDir. Повтор был бы почти no-op, но
              // «почти» стоит минут на каждом деплое. Симлинк кэша фреймворка
              // тоже пропускается: он один на каталог, и перелинковка на
              // следующий сервис только отнимала бы у сборки уже прогретый
              // кэш — вместо этого сервис ещё на разведке получил корень
              // соседа в `ls.frameworkCache`, поэтому его `FD_BUILD_CACHE_DIR`
              // указывает ровно туда, куда ведут симлинки в общем каталоге.
              ls.log(
                `Зависимости уже установлены сервисом ${installedBy} — общий каталог ` +
                  `${ls.appDir}, та же команда установки`,
              );
              emitStep('install', 'success', 'Installed', ls.service.name);
              continue;
            }
            // Per service, keyed on ls.id: a project-wide buildEnv would hand
            // service B the PUBLIC_API_URL of service A — the very leak env
            // scoping exists to prevent (plan Task 3). fileEnv is folded in under
            // the same prefix filter, panel-wins (buildEnvForService).
            await installOneService(
              run,
              installPlans.get(ls.id)!,
              ls.appDir,
              buildEnvForService(
                buildEnv,
                deps,
                project.id,
                ls.id,
                ls.service.fileEnv,
                ls.frameworkCache,
              ),
              paths.shared,
              ls.log,
              cancelSignal,
            );
            // After install (npm ci recreates node_modules wholesale — a link
            // made before it would not survive), before build: the framework's
            // own cache moves to shared/ so it outlives the release. Per
            // service — two Astro services share cache keys but not source
            // images, so one shared image cache would be a correctness bug.
            // Исключение ровно одно и не противоречит этому доводу: сервисы с
            // ОБЩИМ appDir — это буквально один каталог с одними и теми же
            // картинками, и корень у них общий (`ls.frameworkCache`).
            // Python has no node_modules to probe; nothing to link.
            if (installPlans.get(ls.id)!.kind !== 'python') {
              await linkFrameworkCaches(run, ls.appDir, ls.frameworkCache, ls.log, {
                signal: cancelSignal,
              });
            }
            emitStep('install', 'success', 'Installed', ls.service.name);
          }

          // Ports: allocate for web process services without one; release a stale
          // port from a service that is now a worker (Finding I2, per service).
          for (const ls of liveServices) {
            const s = ls.service;
            if (s.runtime !== 'static' && s.role === 'web' && s.port === null) {
              const p = await allocatePort(db, server.id, executor, reserved);
              reserved.add(p);
              s.port = p;
              db.update(services)
                .set({ port: p, updatedAt: now() })
                .where(eq(services.id, ls.id))
                .run();
              ls.log(`Allocated port ${p}`);
            } else if (s.role !== 'web' && s.port !== null) {
              ls.log(`Released port ${s.port} (service is a worker)`);
              s.port = null;
              db.update(services)
                .set({ port: null, updatedAt: now() })
                .where(eq(services.id, ls.id))
                .run();
            }
          }
        } catch (err) {
          // Kill ДО обеих отдач владения (F3 — см. доккомент
          // killBuildIfCancelled): иначе --build-reclaim гонится с ещё
          // живой (stdin-фид) удалённой сборкой.
          await killBuildIfCancelled();
          // Слоты — ДО finishBuildIsolation: она обнуляет buildOwner.
          await finishDepSlots();
          await finishBuildIsolation(releaseDir);
          throw err;
        }
      });

      await step('build', 'Building release', async () => {
        try {
          for (const ls of liveServices) {
            emitStep('build', 'running', 'Building...', ls.service.name);
            // Per service (ls.id), same scoping as install above: service A's
            // PUBLIC_* must not reach service B's build (plan Task 3).
            await buildOneService(
              run,
              ls.service,
              ls.appDir,
              buildEnvForService(
                buildEnv,
                deps,
                project.id,
                ls.id,
                ls.service.fileEnv,
                ls.frameworkCache,
              ),
              ls.log,
              cancelSignal,
              executor,
            );
            emitStep('build', 'success', 'Built', ls.service.name);
          }
        } finally {
          // finally, not after the loop: a thrown build must still hand the tree
          // back, or release pruning breaks for good on this project.
          // Kill ДО обеих отдач владения (F3 — см. доккомент
          // killBuildIfCancelled): иначе --build-reclaim гонится с ещё
          // живой (stdin-фид) удалённой сборкой.
          await killBuildIfCancelled();
          // Слоты — ДО finishBuildIsolation: она обнуляет buildOwner.
          await finishDepSlots();
          await finishBuildIsolation(releaseDir);
        }

        // ПОСЛЕ возврата дерева панели — и то и другое делается её глазами и её
        // руками. Пока каталогом владел сборщик, `test -d dist` отвечал «нет»
        // даже на успешной сборке (обвиняя её в пустом выводе), а chmod для
        // веб-сервера не мог тронуть чужие файлы. Проверка по-прежнему идёт до
        // активации, поэтому сломанная сборка так же не касается живого сайта.
        //
        // Сюда мы не попадаем, если сборка бросила исключение: finally вернёт
        // дерево, а ошибка уйдёт наверх до этих строк.
        for (const ls of liveServices) {
          if (ls.service.runtime !== 'static') {
            // A process service hands only its declared `assets.root` over —
            // never the whole build output. `assets` is null for a static
            // service by construction (resolveServices), so this branch is the
            // only place it can appear.
            if (ls.service.assets) {
              await grantAssetAccess(
                executor,
                paths.base,
                ls.appDir,
                ls.service.assets,
                `[${ls.service.name}] `,
              );
            }
            continue;
          }
          validatePath(ls.service.outputDir, 'outputDir');
          const outDir = shellQuote(`${ls.appDir}/${ls.service.outputDir}`);
          const check = await executor.execShell(
            `test -d ${outDir} && [ -n "$(ls -A ${outDir})" ]`,
            { allowNonZero: true },
          );
          if (check.exitCode !== 0) {
            throw new Error(
              `[${ls.service.name}] Build output ${ls.service.outputDir}/ is missing or empty — nothing to serve`,
            );
          }
          await grantWebServerAccess(executor, paths.base, `${ls.appDir}/${ls.service.outputDir}`);
        }
      });

      await step('env', 'Writing environment', async () => {
        await executor.exec('mkdir', ['-p', `${paths.shared}/env`]);
        // Платформенный слой — одинаковый набор для всех сервисов проекта,
        // поэтому считается один раз, до цикла. К этому моменту порты уже
        // выделены (шаг install), то есть карта полная даже на первом деплое.
        const platformVars = platformEnvVars(
          paths.shared,
          liveServices.map((ls) => ls.service),
        );
        // Сколько сервисов делят один и тот же каталог приложения. Пустой
        // `rootDir` у всех — обязательная топология pnpm-workspace: воркспейс
        // ставится только из корня репозитория, своих lock-файлов у `apps/*`
        // нет. См. ниже, у симлинка `.env`.
        const appDirUsers = new Map<string, string[]>();
        for (const ls of liveServices) {
          appDirUsers.set(ls.appDir, [...(appDirUsers.get(ls.appDir) ?? []), ls.service.name]);
        }
        for (const ls of liveServices) {
          emitStep('env', 'running', 'Writing environment...', ls.service.name);
          const envPath = serviceEnvPath(paths, ls.service.name);
          const { content, count } = renderServiceEnv(
            deps,
            project.id,
            ls.id,
            ls.service.fileEnv,
            platformVars,
          );
          await executor.writeFile(envPath, content, { mode: 0o600 });
          const sharing = appDirUsers.get(ls.appDir)!;
          if (sharing.length > 1) {
            // Каталог общий — симлинка не будет ни у кого.
            //
            // `ln -sfn` перелинковывает, а не отказывается: три сервиса с общим
            // appDir давали три перестановки одной и той же ссылки, и побеждал
            // ПОСЛЕДНИЙ в списке. Приложение, читающее `.env` из cwd через
            // dotenv, тихо получало окружение соседа — включая его секреты.
            // Рантайм через `EnvironmentFile` при этом здоров (юниту адрес
            // файла подставляет пайплайн, шаг restart), от чего подмена только
            // незаметнее. Отдать ссылку «первому» было бы той же лотереей с
            // другим победителем, поэтому не отдаём никому и говорим об этом
            // вслух: у сервиса, который читает `.env` сам, это единственный
            // шанс узнать, почему файла нет.
            ls.log(
              `Симлинк .env не создан: каталог ${ls.appDir} общий у сервисов ` +
                `${sharing.join(', ')} — ссылка перетирала бы соседей. Своё окружение ` +
                `процесс получает из EnvironmentFile=${envPath}.`,
            );
          } else {
            // Each service reads its own .env from its rootDir (apps that load
            // .env from cwd).
            await executor.execShell(
              `mkdir -p ${shellQuote(ls.appDir)} && ` +
                `ln -sfn ${shellQuote(envPath)} ${shellQuote(`${ls.appDir}/.env`)}`,
            );
          }
          ls.log(`Wrote ${count} env var(s)`);
          emitStep('env', 'success', `Wrote ${count} env var(s)`, ls.service.name);
        }
        // `shared/data` — ОДИН каталог на проект (так и было), но ссылка на него
        // теперь висит в каждом каталоге, из которого реально работает сервис, а
        // не только в корне релиза: `WorkingDirectory` юнита — `current/<rootDir>`,
        // и относительный `data/` из монорепо уходил внутрь релиза (§8.7).
        // Дедупликация по каноническому `appDir` — общий каталог у нескольких
        // сервисов (инвариант 17) не повод линковать одно и то же трижды.
        const dataDirs = new Set<string>([releaseDir, ...liveServices.map((ls) => ls.appDir)]);
        for (const dir of dataDirs) {
          await linkSharedData(executor, paths.sharedData, dir, onLog);
        }
      });

      // Многосервисная ветка активируется внутри шага restart: там стоит
      // единственный на весь проект activateRelease. Он и есть точка невозврата.
      pointOfNoReturn();

      // Миграции — ПОСЛЕ точки невозврата и ДО активации. Шаг не эмитится
      // вовсе, если ни один сервис не объявил `run.migrate`: проект без
      // миграций обязан видеть ровно прежний список шагов.
      const migrationTargets = liveServices.filter((ls) => ls.service.migrateCommand);
      if (migrationTargets.length > 0) {
        // `resolveRunUser` здесь зовётся ПЕРВЫМ (шаг restart ниже получит его
        // из мемоизации): миграция обязана идти под учёткой сервиса и читать
        // дерево релиза, а права на дерево выдаёт именно этот вызов. Порядок
        // «--grant после finishDepSlots и после шага env» при этом сохранён —
        // migrate стоит после env (инвариант карты pipeline.md).
        const runUser = await resolveRunUser(
          liveServices.some((ls) => ls.service.runtime !== 'static'),
        );
        const platformVars = platformEnvVars(
          paths.shared,
          liveServices.map((ls) => ls.service),
        );
        await runMigrations(
          migrationTargets.map((ls) => ({
            name: ls.service.name,
            command: ls.service.migrateCommand!,
            cwd: ls.appDir,
            env: serviceEnvMap(deps, project.id, ls.id, ls.service.fileEnv, platformVars),
            log: ls.log,
            emit: (status, message) => emitStep('migrate', status, message, ls.service.name),
          })),
          runUser,
        );
      }

      await step('restart', 'Installing units & restarting', async () => {
        // needsUnit: у проекта, где ВСЕ сервисы статические, юнита не будет
        // вовсе — заводить ради него учётку не за чем (см. resolveRunUser).
        const runUser = await resolveRunUser(
          liveServices.some((ls) => ls.service.runtime !== 'static'),
        );

        // A service that flipped process→static: remove its stale unit (mirror
        // of the legacy node→static reconcile).
        for (const ls of liveServices) {
          if (ls.service.runtime === 'static' && ls.oldRuntime && ls.oldRuntime !== 'static') {
            await removeUnit(executor, ls.service.serviceName);
            ls.log('Removed previous systemd unit (now static)');
          }
        }

        // Install every process service's unit before the single swap.
        for (const ls of liveServices) {
          const s = ls.service;
          if (s.runtime === 'static') continue;
          emitStep('restart', 'running', 'Installing unit...', s.name);
          await installUnit(executor, {
            serviceName: s.serviceName,
            workingDir: ls.currentAppDir,
            startCmd: s.startCommand!,
            port: s.port,
            envFilePath: serviceEnvPath(paths, s.name),
            runUser,
            expectedRunUser: deriveUnixUser(project.name),
            writablePaths: [paths.shared],
            runtime: s.runtime === 'python' ? 'python' : 'node',
            role: s.role,
            venvBin: s.runtime === 'python' ? `${ls.currentAppDir}/.venv/bin` : undefined,
            extraPath: s.extraPath ?? project.extraPath ?? undefined,
            limitNofile: s.limitNofile ?? project.limitNofile ?? undefined,
            memMax: s.memMax ?? project.memMax ?? undefined,
            cpuQuota: s.cpuQuota ?? project.cpuQuota ?? undefined,
          });
          await enableUnit(executor, s.serviceName);
        }

        // The single atomic swap for the whole project.
        await activateRelease(executor, paths, releaseDir);
        activated = true;

        // Restart every process service; a worker's crash-loop baseline is read
        // just before its own restart.
        for (const ls of liveServices) {
          const s = ls.service;
          if (s.runtime === 'static') continue;
          if (s.role === 'worker') {
            workerBaselines.set(ls.id, (await unitProps(executor, s.serviceName)).nRestarts);
          }
          try {
            await restartUnit(executor, s.serviceName);
          } catch (err) {
            const rolled = await rollbackAll();
            throw new Error(
              `[${s.name}] Service failed to restart${rolled ? ' — previous release restored' : ''}: ` +
                (err instanceof Error ? err.message : String(err)),
            );
          }
          emitStep('restart', 'success', 'Restarted', s.name);
        }
      });

      await step('healthcheck', 'Health check', async () => {
        // Одно окно выдержки на ВСЕХ воркеров, а не по 10 секунд на каждого.
        //
        // Выдержка нужна, потому что воркер, умирающий на импорте, для systemd
        // всё это время выглядит active/running (инвариант 3 в карте пайплайна;
        // Les-Mubles 2026-08-12). Но отсчитывать её последовательно незачем:
        // перезапуски всех юнитов уже позади, значит к концу общей паузы
        // наименьшая выдержка — у последнего перезапущенного, и она полная.
        // Раньше два бота стоили 20 секунд, три — 30; теперь — 10 при любом
        // числе воркеров.
        const workers = liveServices.filter(
          (ls) => ls.service.runtime !== 'static' && ls.service.role === 'worker',
        );
        if (workers.length > 0) {
          await sleep(workerSettleMs());
        }
        for (const ls of liveServices) {
          const s = ls.service;
          if (s.runtime === 'static') continue; // output already verified pre-activate
          emitStep('healthcheck', 'running', 'Checking health...', s.name);
          if (s.role === 'worker') {
            const healthy = await workerHealthCheck(
              executor,
              s.serviceName,
              workerBaselines.get(ls.id) ?? 0,
              ls.log,
              0, // выдержка уже отстояна общим окном выше
            );
            if (!healthy) {
              // ДО отката: rollbackAll перезапускает юниты прошлого релиза, и
              // после него хвост журнала — это уже вывод восстановленного
              // процесса, а не того, который не поднялся (§3.38а).
              await logUnitJournalTail(executor, s.serviceName, ls.log);
              const rolled = await rollbackAll();
              throw new Error(
                `[${s.name}] Worker health check failed — unit ${s.serviceName} is not active/running` +
                  (rolled ? ' — previous release restored' : ''),
              );
            }
            emitStep('healthcheck', 'success', 'Healthy', s.name);
            continue;
          }
          const healthy = await webHealthCheck(executor, s.port!, s.healthcheckPath, ls.log);
          if (!healthy) {
            // §3.38а — живой случай, ради которого это и есть: «Health check
            // failed on :4300/» без хвоста журнала не отвечает НИ НА ЧТО.
            await logUnitJournalTail(executor, s.serviceName, ls.log);
            const rolled = await rollbackAll();
            throw new Error(
              `[${s.name}] Health check failed on :${s.port}${s.healthcheckPath} after ${HEALTH_RETRIES} attempts` +
                (rolled ? ' — previous release restored' : ''),
            );
          }
          emitStep('healthcheck', 'success', 'Healthy', s.name);
        }
      });

      // Mirror the primary service into projects.kind/port BEFORE the proxy step
      // (collectServerSites reads projects during Phase 2; the UI is still
      // single-service — D-P2-5).
      const primary = pickPrimary(resolved.services);

      // Смена primary — переезд платформенного адреса проекта с одного порта на
      // другой. Конфиг Caddy рендерится из строк БД целиком на каждом
      // применении, поэтому старый маршрут исчезает сам; молчащим остаётся
      // только ЖУРНАЛ, а это ровно тот случай, который на живом стенде ловили
      // чтением конфига через admin-сокет. `dbServiceRows` — снимок ДО этого
      // деплоя, и читается он тем же правилом (`pickPrimaryOf`), что применял
      // прошлый деплой, поэтому строка появляется только на настоящей смене.
      // Первый деплой проекта (строк ещё нет) сменой не считается.
      //
      // §3.51: остановленные строки из пула ИСКЛЮЧАЮТСЯ — ровно как их
      // исключает `collectServerSites` (`ne(services.status, 'stopped')` в
      // `server/src/services/caddy-service.ts`), то есть тот единственный код,
      // который решает, кто на самом деле держал адрес. Без фильтра строка
      // называла «прежним главным» сервис, погашенный владельцем: маршрут при
      // этом был корректен всегда (конфиг рендерится из живых строк), врал
      // только журнал — а он здесь и есть весь смысл сообщения. Пул опустел
      // (все прежние сервисы остановлены) — сменой это не считается, как и
      // первый деплой: отбирать адрес было не у кого.
      const previousPrimary = pickPrimaryOf(dbServiceRows.filter((r) => r.status !== 'stopped'));
      if (previousPrimary && previousPrimary.name !== primary.name) {
        onLog(
          `Primary service changed: ${previousPrimary.name} → ${primary.name} ` +
            `(the project's platform address and domains now point at ${primary.name})`,
        );
      }

      db.update(projects)
        .set({ kind: primary.kind, port: primary.port, updatedAt: now() })
        .where(eq(projects.id, project.id))
        .run();
    } else {
      // ── Legacy single-service path — byte-identical to the pre-multiservice
      // pipeline (same step names/order, same log lines, shared/.env, same
      // unit). The one addition is keeping the backing `services` row in sync
      // so the rest of the system can read it. ──
      const service = resolved.services[0]!;
      // Captured BEFORE ensureServiceRow syncs the row to the resolved shape —
      // this is the runtime the PREVIOUS topology actually ran, which the
      // rollback below needs to know (static→process conversions have no
      // previous unit to restore).
      const oldRuntime = service.dbServiceId
        ? (dbRowById.get(service.dbServiceId)?.runtime ?? null)
        : null;
      const serviceId = ensureServiceRow(service, 0);

      // Lazy port allocation — also covers a project switched to kind=node.
      // Only web-role process services listen on a port; a worker (e.g. a
      // Telegram bot) has nothing to bind and must stay port=null end to end.
      let port = service.port ?? project.port;
      if (service.runtime !== 'static' && service.role === 'web' && port === null) {
        port = await allocatePort(db, server.id, executor);
        onLog(`Allocated port ${port}`);
      }

      // A previously-deployed web service (port allocated) redeploys resolving
      // to role='worker': release the stale port before it gets persisted below
      // and baked into the unit/proxy config. Otherwise the worker's unit still
      // gets `Environment=PORT=<stale>`, collectServerSites() only skips
      // port===null so the platform address keeps reverse_proxy-ing to a dead
      // port (502), and the port row stays reserved forever (Finding I2).
      if (service.role !== 'web' && port !== null) {
        onLog(`Released port ${port} (service is a worker)`);
        port = null;
      }

      // Persist the kind the repo's frostdeploy.json actually resolved to (and,
      // for node, the freshly allocated port) BEFORE the 'proxy' step below.
      // collectServerSites() reads projects.kind/port straight from the DB to
      // decide file_server vs reverse_proxy — leaving this stale until the very
      // end of the deploy (as it used to be) meant a static→node switch got
      // routed as file_server against a dist/ that was never built (404 despite
      // a healthy unit), and a node→static switch got routed as reverse_proxy
      // with a null port, which throws inside renderCaddyConfig (AUDIT: stale
      // kind at proxy time).
      db.update(projects)
        .set({ kind: service.kind, port, updatedAt: now() })
        .where(eq(projects.id, project.id))
        .run();
      // Deferred past runTeardown (see survivingPortSync) — a torn-down sibling
      // may still hold this port until then; writing it now would clash on
      // UNIQUE(server_id, port).
      survivingPortSync = { id: serviceId, port };

      const appDir = serviceAppDir('', service.rootDir); // set in the install step
      let releaseAppDir = appDir;
      const currentAppDir = serviceAppDir(paths.current, service.rootDir);

      // Public build-time vars (PUBLIC_*/VITE_/…) must reach the build or a
      // static site ships them empty (silent 404s in prod — see the plan's §1).
      // Install gets the same set as build: a postinstall that reads a public
      // base URL should behave like the build command (plan Task 2; matches
      // guest-pipeline.ts:270,283). buildExposedEnv admits a key on a public
      // prefix OR on the owner's per-variable `buildExposed` opt-in — nothing
      // else reaches this argv-to-sudo environment (§4.3), and the opt-in is an
      // explicit panel choice made against a UI warning that the value becomes
      // visible in `ps` to every account on the host.
      const serviceBuildEnv = {
        ...buildEnv,
        // Same escape hatch as buildEnvForService on the multi branch: a
        // project's own config can point its framework cache here (Option B of
        // the framework-cache plan). 'app' is the legacy service name.
        FD_BUILD_CACHE_DIR: frameworkCacheRoot(paths.sharedCache, service.name),
        ...buildExposedEnv(deps.getEnvVars(project.id, serviceId)),
      };

      // Install is reported on its own rather than folded into 'build'. It is
      // usually the longest part of a deploy, and running it inside the build step
      // left the Install indicator grey for the whole deploy while the progress
      // bar appeared to skip it entirely.
      await step('install', 'Installing dependencies', async () => {
        previousRelease = await currentRelease(executor, paths);
        releaseDir = await createRelease(executor, paths, relName, onLog);
        releaseAppDir = serviceAppDir(releaseDir, service.rootDir);
        // Разведка дерева — пока оно принадлежит панели (см. detectServiceInstall).
        const installPlan = trackDepSlot(
          await detectServiceInstall(
            executor,
            service,
            releaseAppDir,
            paths.sharedCache,
            service.name,
            migrateDepStore,
            onLog,
          ),
        );
        // См. комментарий у multi-ветки: человеческий отказ до сборки.
        if (installPlan.kind === 'python' && installPlan.pm === 'pip') {
          await assertVenvSupport(executor);
        }
        // Under try for the same reason as the multi branch above: a failed
        // install must hand the tree back, or release pruning breaks for good.
        try {
          await setUpBuildIsolation(releaseDir);
          await installOneService(
            run,
            installPlan,
            releaseAppDir,
            serviceBuildEnv,
            paths.shared,
            onLog,
            cancelSignal,
          );
          // After install (npm ci recreates node_modules wholesale), before
          // build: symlink the framework's own cache into shared/ so it
          // survives the release — see framework-cache.ts. Python has no
          // node_modules to probe; nothing to link.
          if (installPlan.kind !== 'python') {
            await linkFrameworkCaches(
              run,
              releaseAppDir,
              frameworkCacheRoot(paths.sharedCache, service.name),
              onLog,
              { signal: cancelSignal },
            );
          }
        } catch (err) {
          // Kill ДО обеих отдач владения (F3 — см. доккомент
          // killBuildIfCancelled): иначе --build-reclaim гонится с ещё
          // живой (stdin-фид) удалённой сборкой.
          await killBuildIfCancelled();
          // Слоты — ДО finishBuildIsolation: она обнуляет buildOwner.
          await finishDepSlots();
          await finishBuildIsolation(releaseDir);
          throw err;
        }
      });

      await step('build', 'Building release', async () => {
        try {
          await buildOneService(
            run,
            service,
            releaseAppDir,
            serviceBuildEnv,
            onLog,
            cancelSignal,
            executor,
          );
        } finally {
          // Kill ДО обеих отдач владения (F3 — см. доккомент
          // killBuildIfCancelled): иначе --build-reclaim гонится с ещё
          // живой (stdin-фид) удалённой сборкой.
          await killBuildIfCancelled();
          // Слоты — ДО finishBuildIsolation: она обнуляет buildOwner.
          await finishDepSlots();
          await finishBuildIsolation(releaseDir);
        }
        // After the tree is back with the panel (same ordering reason as the
        // multi branch: the chmod is hers to make), and before the fork below —
        // a legacy static project never carries an `assets` block, so this runs
        // for exactly the process services that declared one.
        if (service.assets) {
          await grantAssetAccess(executor, paths.base, releaseAppDir, service.assets, '');
        }
      });

      await step('env', 'Writing environment', async () => {
        const { content, count } = renderServiceEnv(
          deps,
          project.id,
          serviceId,
          service.fileEnv,
          // Соседей у единственного сервиса нет (инвариант 18), а `shared/` есть
          // у каждого проекта — и одиночный проект с `rootDir` (FNO) как раз тот
          // случай, ради которого §8.7 и чинится. Слой самый нижний: панель и
          // `run.env` побеждают.
          platformEnvVars(paths.shared),
        );
        await executor.writeFile(paths.sharedEnv, content, { mode: 0o600 });
        await linkSharedEnv(executor, paths, releaseDir);
        // `shared/data` — тем же `linkSharedData`, что и в multi-ветке, и в те
        // же каталоги: корень релиза плюс каталог сервиса, когда `rootDir`
        // задан (§8.7). Set — на случай, когда это один и тот же каталог.
        for (const dir of new Set([releaseDir, releaseAppDir])) {
          await linkSharedData(executor, paths.sharedData, dir, onLog);
        }
        onLog(`Wrote ${count} env var(s)`);
      });

      // Устаревшая ветка активируется в двух разных местах: статика — шагом
      // `activate`, процесс — внутри шага `restart`. Точка невозврата поэтому
      // стоит ОДНА и до развилки: ниже начинается механика, которая трогает
      // живой сайт (снятие устаревшего юнита при node → static, перестановка
      // симлинка, рестарт), и брошенная посреди неё отмена оставила бы проект
      // разобранным наполовину. Ровно то же место, что и в многосервисной
      // ветке: сразу после шага `env`, прямо перед активацией.
      pointOfNoReturn();

      // Миграции стоят ДО развилки: активация у статики (шаг `activate`) и у
      // процесса (внутри шага `restart`) в разных местах, а миграция обязана
      // пройти раньше обеих. Шага не будет вовсе, если `run.migrate` не объявлен.
      if (service.migrateCommand) {
        const runUser = await resolveRunUser(service.kind !== 'static');
        await runMigrations(
          [
            {
              name: service.name,
              command: service.migrateCommand,
              cwd: releaseAppDir,
              env: serviceEnvMap(
                deps,
                project.id,
                serviceId,
                service.fileEnv,
                platformEnvVars(paths.shared),
              ),
              log: onLog,
            },
          ],
          runUser,
        );
      }

      if (service.kind === 'static') {
        // Reconcile a project that USED to run as a node service: if a systemd
        // unit / per-site user / allocated port is still around from a previous
        // node deploy, tear it down so it doesn't keep serving a stale release or
        // hold a port forever (AUDIT T2.11).
        if (project.kind === 'node' || project.port !== null) {
          await step('reconcile', 'Removing stale service (node → static)', async () => {
            await removeUnit(executor, service.serviceName);
            if (project.unixUser) await removeProjectUser(executor, project.unixUser);
            db.update(projects)
              .set({ port: null, updatedAt: now() })
              .where(eq(projects.id, project.id))
              .run();
            db.update(services)
              .set({ port: null, updatedAt: now() })
              .where(eq(services.id, serviceId))
              .run();
            onLog('Removed previous systemd unit and freed the port');
          });
        }

        await step('healthcheck', 'Verifying build output', async () => {
          validatePath(service.outputDir, 'outputDir');
          const outDir = shellQuote(`${releaseAppDir}/${service.outputDir}`);
          const check = await executor.execShell(
            `test -d ${outDir} && [ -n "$(ls -A ${outDir})" ]`,
            { allowNonZero: true },
          );
          if (check.exitCode !== 0) {
            throw new Error(
              `Build output ${service.outputDir}/ is missing or empty — nothing to serve`,
            );
          }
          await grantWebServerAccess(executor, paths.base, `${releaseAppDir}/${service.outputDir}`);
        });

        await step('activate', 'Activating release', async () => {
          await activateRelease(executor, paths, releaseDir);
        });
        activated = true;
        // Caddy's file_server root points through `current` — no reload needed
      } else {
        // Разрешается внутри шага `restart` (ниже), а не здесь: `resolveRunUser`
        // ходит на целевой хост и, если проект мигрирует с `frostdeploy` на
        // персонального пользователя, выдаёт ему права на дерево — это работа
        // шага, а не объявления переменной. `rollbackToPrevious` ниже
        // рантайм-пользователя не читает вовсе (только симлинк и юнит), так что
        // порядок объявлений ему безразличен.
        let runUser = 'frostdeploy';
        // Set (worker role only) just before restartUnit in the 'restart' step
        // below, read back in the 'healthcheck' step's crash-loop comparison.
        let workerBaseline = 0;

        // Restore the previous release and restart. Best-effort restart (the old
        // unit could also fail). Shared by the restart-failure and
        // healthcheck-failure paths so BOTH roll back (AUDIT T1.3).
        const rollbackToPrevious = async (): Promise<boolean> => {
          if (!previousRelease || !activated) return false;
          onLog('Rolling back to previous release');
          warnSchemaAheadOfCode();
          await activateRelease(executor, paths, previousRelease);
          if (oldRuntime === 'static') {
            // static→process conversion: the previous topology had no unit at
            // all (Caddy serves files straight through current/). The unit this
            // deploy installed can only run the dead release's code — stop it
            // instead of "restoring" a process that never existed.
            await stopUnit(executor, service.serviceName);
            onLog('Previous release restored (static — unit stopped)');
            return true;
          }
          try {
            await restartUnit(executor, service.serviceName);
            // The restored release may not be able to run this unit at all
            // (runtime conversions, rows out of sync) — verify it actually
            // came back and stop it rather than leave an endless crash loop.
            await sleep(workerSettleMs());
            const p = await unitProps(executor, service.serviceName);
            if (p.activeState !== 'active' || p.subState !== 'running') {
              await stopUnit(executor, service.serviceName);
            }
          } catch {
            /* previous unit may also fail; status is reported below */
          }
          const restored = await unitStatus(executor, service.serviceName);
          onLog(`Previous release restored (service: ${restored})`);
          return true;
        };

        await step('restart', 'Installing unit & restarting', async () => {
          // Per-site isolation: ensure fd-<name> exists and can reach the tree
          // via its group before the service (User=fd-<name>) starts. Эта же
          // строка мигрирует проект, у которого персонального пользователя ещё
          // нет (QA F-22) — подробности у resolveRunUser. `true`: сюда попадает
          // только процессная ветка, юнит будет обязательно.
          runUser = await resolveRunUser(true);
          await installUnit(executor, {
            serviceName: service.serviceName,
            workingDir: currentAppDir,
            startCmd: service.startCommand!,
            // Workers keep `port` null all the way through (no HTTP endpoint to
            // bind); passing the variable straight through — no `!` — is what
            // makes that possible instead of coercing it to a bogus number.
            port,
            envFilePath: paths.sharedEnv,
            runUser,
            expectedRunUser: deriveUnixUser(project.name),
            writablePaths: [paths.shared],
            // Narrowing, not a default: 'static' never reaches this branch (it
            // takes the `if (service.kind === 'static')` path above and never
            // installs a unit at all), so the only two runtimes seen here are
            // 'node' and 'python'.
            runtime: service.runtime === 'python' ? 'python' : 'node',
            role: service.role,
            // venv's python/pip must resolve before the system ones on PATH.
            venvBin: service.runtime === 'python' ? `${currentAppDir}/.venv/bin` : undefined,
            extraPath: project.extraPath ?? undefined,
            limitNofile: project.limitNofile ?? undefined,
            memMax: project.memMax ?? undefined,
            cpuQuota: project.cpuQuota ?? undefined,
          });
          await enableUnit(executor, service.serviceName);
          await activateRelease(executor, paths, releaseDir);
          activated = true;
          // Crash-loop baseline for a worker MUST be read before the restart
          // below — it is the "restarts so far" count the post-restart check
          // compares against, not a number from after the very restart it's
          // meant to validate.
          if (service.role === 'worker') {
            workerBaseline = (await unitProps(executor, service.serviceName)).nRestarts;
          }
          try {
            await restartUnit(executor, service.serviceName);
          } catch (err) {
            // A hard restart failure (invalid unit, ExecStart exits immediately)
            // would otherwise leave `current` on the broken release unrestored.
            const rolled = await rollbackToPrevious();
            throw new Error(
              `Service failed to restart${rolled ? ' — previous release restored' : ''}: ` +
                (err instanceof Error ? err.message : String(err)),
            );
          }
        });

        await step('healthcheck', 'Health check', async () => {
          if (service.role === 'worker') {
            const healthy = await workerHealthCheck(
              executor,
              service.serviceName,
              workerBaseline,
              onLog,
            );
            if (!healthy) {
              // Та же функция и тот же порядок, что в мультиветке (инвариант 7):
              // журнал читается ДО отката, иначе в нём уже вывод прошлого релиза.
              await logUnitJournalTail(executor, service.serviceName, onLog);
              const rolled = await rollbackToPrevious();
              throw new Error(
                `Worker health check failed — unit ${service.serviceName} is not active/running, ` +
                  `or restarted during the settle window` +
                  (rolled ? ' — previous release restored' : ''),
              );
            }
            return;
          }
          const healthy = await webHealthCheck(executor, port!, service.healthcheckPath, onLog);
          if (!healthy) {
            await logUnitJournalTail(executor, service.serviceName, onLog);
            const rolled = await rollbackToPrevious();
            throw new Error(
              `Health check failed on :${port}${service.healthcheckPath} after ${HEALTH_RETRIES} attempts` +
                (rolled ? ' — previous release restored' : ''),
            );
          }
        });
      }
    }

    // Deferred reconcile-teardown (review C1/I1): now that activation and every
    // health check have succeeded, remove the units + rows for services dropped
    // from the resolved set. Runs for BOTH modes and BEFORE the proxy step so a
    // dropped web service's route is reconciled away in the same deploy. No-op
    // (and byte-identical to the pre-multiservice legacy path) when nothing was
    // dropped.
    await runTeardown();

    // Now that any port-holding teardown row is gone, the legacy surviving
    // service can safely claim its (possibly adopted) port.
    if (survivingPortSync) {
      db.update(services)
        .set({ port: survivingPortSync.port, updatedAt: now() })
        .where(eq(services.id, survivingPortSync.id))
        .run();
    }

    // Caddy: re-render the whole server's config, always.
    //
    // This used to be gated on `project.domain`, which predates the derived
    // platform address. A project with no CUSTOM domain still answers on
    // <name>.<platform-domain> — and nothing else in the create-then-deploy
    // path applies a config — so the gate meant a brand-new project deployed
    // successfully to an address that Caddy had never been told about. It also
    // skipped the apply for a node project whose port is allocated lazily
    // during this very deploy, leaving the route pointing at no port at all.
    //
    // Ungated rather than `project.domain || platformAddress(...)`: the config
    // is the whole server's, not this project's, so a deploy is also how the
    // system routes (the panel's own domain, cms.<platform>) and other
    // projects' addresses get reconciled. A project with nothing to serve is
    // exactly the case where skipping would strand them.
    await step('proxy', 'Updating proxy config', async () => {
      const sites = collectServerSites(db, server.id);
      await applyCaddyConfig(executor, renderCaddyConfig(sites));
    });

    await step('cleanup', 'Pruning old releases', async () => {
      await pruneReleases(executor, paths, onLog);
    });

    logTimingSummary();
    const durationMs = Date.now() - start;
    db.update(deployments)
      .set({ status: 'success', durationMs, finishedAt: now() })
      .where(eq(deployments.id, payload.deploymentId))
      .run();
    // Every service row this deploy touched was set to 'deploying' by
    // ensureServiceRow; all that survived are now active.
    //
    // `configDirty` снимается ЗДЕСЬ же и только здесь: правка настроек стала
    // правдой на машине ровно в тот момент, когда сервис успешно развёрнут
    // (MS-F10). Снимать её раньше — в момент чтения настроек — значило бы
    // потерять правку, если деплой упадёт на следующем шаге.
    db.update(services)
      .set({ status: 'active', configDirty: false, updatedAt: now() })
      .where(and(eq(services.projectId, project.id), eq(services.status, 'deploying')))
      .run();
    db.update(projects)
      .set({
        currentSha: payload.sha,
        status: 'active',
        // Persist the kind the repo's frostdeploy.json actually resolved to, so
        // the DB (and thus deleteProject cleanup / the UI) reflects reality after
        // a node↔static switch (AUDIT T2.11).
        kind: pickPrimary(resolved.services).kind,
        updatedAt: now(),
      })
      .where(eq(projects.id, project.id))
      .run();
    emit({
      type: 'complete',
      message: `Deploy successful in ${(durationMs / 1000).toFixed(1)}s`,
      timestamp: now(),
    });

    // Сайт только что выкатили — самый честный момент спросить у него
    // иконку. Строго ПОСЛЕ `complete`: заход фоновый, деплой его не ждёт и
    // не падает, если чужой сайт не ответил (favicon-service ловит всё сам).
    refreshProjectFaviconInBackground(db, project.id);

    // И превью — по тем же правилам и в том же месте (§3.12, автоматика
    // 2026-09-04). ТОЛЬКО отсюда, с единственного пути успеха: упавший деплой
    // живой сайт не меняет вовсе — релиз атомарный, симлинк не переключается
    // (инвариант 1), — значит и снимать после него нечего.
    //
    // Вызов синхронный и `void`: деплой не ждёт съёмку, не ловит её
    // исключений и не видит её отказов у себя в логе. Всё, включая паузу на
    // прогрев сайта и повтор при занятом слоте, — внутри
    // `screenshot-scheduler.ts`; здесь ровно одна строка, как у иконки.
    captureProjectScreenshotAfterDeploy(db, project.id);
  } catch (err) {
    // Отмена приходит сюда двумя путями, и оба здесь равнозначны: убитая
    // командой ошибка «Command aborted: …» (обычный случай — signal оборвал
    // install/build) и DeployCancelledError из точки невозврата. Различать их
    // незачем — важен факт запроса, поэтому первым делом спрашиваем реестр.
    //
    // Это НЕ отказ: fail() не вызывается, rollback-механику мы не трогаем (до
    // активации живой сайт вообще не тронут — это инвариант пайплайна), ошибка
    // наверх не летит. Джоб завершается штатно, completeJob без error.
    if (err instanceof DeployCancelledError || wasCancelRequested(payload.deploymentId)) {
      onLog('Деплой отменён');

      // Недостроенный релиз убираем сразу: он никогда не станет живым, а
      // pruneReleases до него доберётся только на следующем деплое.
      //
      // Аргументами, а не через execShell: путь не проходит через шелл, и
      // экранировать в argv нечего (тот же приём, что в pruneReleases). Ошибка
      // удаления только логируется — каталог могло не отдать `--build-reclaim`,
      // и ронять из-за уборки уже отменённый деплой незачем: следующий деплой
      // подберёт его своим prune.
      if (cleanupExecutor && releaseDir) {
        try {
          const removed = await cleanupExecutor.exec('rm', ['-rf', releaseDir], {
            allowNonZero: true,
          });
          if (removed.exitCode !== 0) {
            onLog(
              `⚠ Не удалось удалить незавершённый релиз ${releaseDir} ` +
                `(${(removed.stderr || removed.stdout).trim() || `exit ${removed.exitCode}`})`,
            );
          }
        } catch (rmErr) {
          onLog(`⚠ Не удалось удалить незавершённый релиз ${releaseDir}: ${String(rmErr)}`);
        }
      }

      db.update(deployments)
        .set({ status: 'cancelled', durationMs: Date.now() - start, finishedAt: now() })
        .where(eq(deployments.id, payload.deploymentId))
        .run();
      // Проект возвращается в то состояние, в котором был ДО деплоя, а не в
      // 'error': отменённый деплой — не поломка. 'active' если проект уже
      // что-то отдаёт (currentSha есть — живой релиз не тронут), иначе
      // 'created' — деплоя у него ещё не было ни одного.
      const restored = project.currentSha ? ('active' as const) : ('created' as const);
      db.update(projects)
        .set({ status: restored, updatedAt: now() })
        .where(eq(projects.id, project.id))
        .run();
      // Строки сервисов ensureServiceRow перевёл в 'deploying' — иначе UI
      // навсегда показывал бы «деплоится». Но не всем одно и то же:
      // СОЗДАННЫЕ этим деплоем строки уходят в 'created', а не в restored.
      // Отдать новой строке 'active' значило бы покрасить зелёным сервис,
      // которого нет: юнит ему не ставили, релиз не активировали. Порядок
      // важен — сперва созданные, они выходят из 'deploying', и следующий
      // апдейт их уже не видит.
      if (createdServiceIds.size > 0) {
        db.update(services)
          .set({ status: 'created', updatedAt: now() })
          .where(
            and(
              eq(services.projectId, project.id),
              eq(services.status, 'deploying'),
              inArray(services.id, [...createdServiceIds]),
            ),
          )
          .run();
      }
      db.update(services)
        .set({ status: restored, updatedAt: now() })
        .where(and(eq(services.projectId, project.id), eq(services.status, 'deploying')))
        .run();
      emit({
        type: 'status',
        status: 'cancelled',
        message: 'Деплой отменён',
        timestamp: now(),
        // Шина адресуется по projectId, поэтому это терминальное событие
        // получает и консоль, открытая на ДРУГОМ деплое того же проекта
        // (например, стоящем в очереди) — и, увидев 'cancelled', она закрывала
        // бы себя чужой отменой. Имя деплоя здесь — то, по чему фильтр в
        // routes/deploys.ts отличает «отменили мой» от «отменили соседний».
        deploymentId: payload.deploymentId,
      });
      return;
    }

    const message = err instanceof Error ? err.message : String(err);
    onLog(`ERROR: ${message}`);
    // Surviving service rows (rollbackAll already deleted the ones created in
    // this deploy) go to 'error' alongside the project.
    //
    // First-multi-deploy-failure residue: when the very first multi deploy of a
    // project fails BEFORE activation (so rollbackAll's `activated` guard is
    // false and it deletes nothing), the rows just inserted by ensureServiceRow
    // are intentionally KEPT — flipped from 'deploying' to 'error' here rather
    // than deleted. They carry the resolved shape (serviceName, rootDir, etc.)
    // so the next deploy resolves them as `action:'keep'` and retries in place
    // instead of re-allocating fresh serviceNames/ports. The status shows the
    // failure in the UI; a successful redeploy flips them back to 'active'.
    db.update(services)
      .set({ status: 'error', updatedAt: now() })
      .where(and(eq(services.projectId, project.id), eq(services.status, 'deploying')))
      .run();
    fail(message);
    throw err;
  } finally {
    clearTimeout(timeoutGuard);
    // Со СВОИМ signal: если lease-sweep успел перевыдать джоб, в реестре уже
    // живёт запись нового обработчика, и безусловное удаление сделало бы новый
    // деплой неотменяемым (см. unregisterDeploy).
    unregisterDeploy(payload.deploymentId, cancelSignal);
  }
}
