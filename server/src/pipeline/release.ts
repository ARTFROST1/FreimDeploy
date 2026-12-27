import type { Executor } from '../lib/executor/index.js';
import { shellQuote } from '../lib/executor/index.js';

const KEEP_RELEASES = 5;
const SAFE_PATH_RE = /^[\w./-]+$/;

export function validatePath(path: string, label: string): void {
  if (!path || !SAFE_PATH_RE.test(path) || path.includes('..')) {
    throw new Error(`Invalid ${label}: "${path}" contains unsafe characters`);
  }
}

export interface ProjectPaths {
  base: string;
  src: string;
  releases: string;
  current: string;
  shared: string;
  sharedEnv: string;
  sharedData: string;
  /** Cache root that survives between releases: package-manager caches
   *  (buildCacheEnv) and framework build caches (framework-cache.ts) both
   *  live under here — one definition, so they can never drift apart. */
  sharedCache: string;
}

export function projectPaths(baseDir: string): ProjectPaths {
  validatePath(baseDir, 'baseDir');
  return {
    base: baseDir,
    src: `${baseDir}/src`,
    releases: `${baseDir}/releases`,
    current: `${baseDir}/current`,
    shared: `${baseDir}/shared`,
    sharedEnv: `${baseDir}/shared/.env`,
    sharedData: `${baseDir}/shared/data`,
    sharedCache: `${baseDir}/shared/.cache`,
  };
}

/**
 * Per-service env file path (multiservice mode): `shared/env/<name>.env`.
 * Legacy mode keeps the single `shared/.env` (paths.sharedEnv). The service
 * `name` is regex-constrained upstream (resolveServices), re-validated here so
 * a bad name can never escape the shared dir.
 */
export function serviceEnvPath(paths: ProjectPaths, name: string): string {
  validatePath(name, 'service name');
  return `${paths.shared}/env/${name}.env`;
}

export function releaseName(sha: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `${ts}-${sha.slice(0, 7)}`;
}

export async function ensureLayout(executor: Executor, paths: ProjectPaths): Promise<void> {
  await executor.exec('mkdir', ['-p', paths.releases, paths.shared, paths.sharedData]);
}

/**
 * Materialize a release: copy the checked-out source (sans .git/node_modules)
 * into releases/<name>. The live site is untouched during build.
 */
export async function createRelease(
  executor: Executor,
  paths: ProjectPaths,
  name: string,
  onLog?: (line: string) => void,
): Promise<string> {
  const releaseDir = `${paths.releases}/${name}`;
  await executor.exec(
    'rsync',
    ['-a', '--exclude=.git', '--exclude=node_modules', `${paths.src}/`, `${releaseDir}/`],
    { onLog, timeout: 300_000 },
  );
  return releaseDir;
}

/**
 * Symlink the legacy shared `.env` into the release root.
 *
 * `shared/data` НЕ здесь: с §8.7 его линкует `linkSharedData`
 * (`deploy-pipeline.ts`) — и не только в корень релиза, а в каждый каталог, из
 * которого реально работает сервис (`WorkingDirectory` юнита — это
 * `current/<rootDir>`). Одна функция на обе ветки пайплайна: пока `data`
 * вешался прямо здесь, у legacy и multi разъезжалась бы ещё и реакция на
 * настоящий `data/`, приехавший из репозитория.
 */
export async function linkSharedEnv(
  executor: Executor,
  paths: ProjectPaths,
  releaseDir: string,
): Promise<void> {
  await executor.execShell(
    `ln -sfn ${shellQuote(paths.sharedEnv)} ${shellQuote(`${releaseDir}/.env`)}`,
  );
}

/**
 * Atomic activation: build the symlink under a temp name, then rename over
 * `current`. rename(2) is atomic — a reader sees either the old or the new
 * release, never a broken link.
 */
export async function activateRelease(
  executor: Executor,
  paths: ProjectPaths,
  releaseDir: string,
): Promise<void> {
  const tmp = `${paths.base}/.current.tmp`;
  // GNU mv needs -T (no-target-directory); BSD/macOS mv uses -h. Try both so
  // dev on macOS and prod on Linux behave identically.
  await executor.execShell(
    `ln -sfn ${shellQuote(releaseDir)} ${shellQuote(tmp)} && ` +
      `(mv -Tf ${shellQuote(tmp)} ${shellQuote(paths.current)} 2>/dev/null || ` +
      `mv -hf ${shellQuote(tmp)} ${shellQuote(paths.current)})`,
  );
}

/** The release `current` points at right now (null if none) */
export async function currentRelease(
  executor: Executor,
  paths: ProjectPaths,
): Promise<string | null> {
  const result = await executor.exec('readlink', [paths.current], { allowNonZero: true });
  if (result.exitCode !== 0) return null;
  const target = result.stdout.trim();
  return target || null;
}

/** List releases, newest first (names sort chronologically) */
export async function listReleases(executor: Executor, paths: ProjectPaths): Promise<string[]> {
  const result = await executor.exec('ls', ['-1', paths.releases], { allowNonZero: true });
  if (result.exitCode !== 0) return [];
  return result.stdout.split('\n').filter(Boolean).sort().reverse();
}

/**
 * Remove old releases, keeping KEEP_RELEASES and never the active one.
 *
 * Уборка — ПОСЛЕДНИЙ шаг деплоя: сайт к этому моменту уже собран, активирован и
 * прошёл health check. Поэтому неудаляемый старый каталог здесь не имеет права
 * ронять деплой — он предупреждает.
 *
 * Откуда берётся неудаляемый каталог: релиз, побывавший у сборщика и не
 * вернувшийся панели. `--build-reclaim` мог упасть (finishBuildIsolation это
 * логирует и идёт дальше), либо каталог остался от версии, где возврат делался
 * только на шаге build. Панель в группе проекта не состоит, а `rm -rf` требует
 * записи в КАЖДЫЙ удаляемый подкаталог — отсюда EACCES.
 *
 * Раньше это красило успешный деплой в «failed» на самом последнем шаге:
 * человек видел ошибку, шёл передеплоивать работающий сайт, и получал ту же
 * ошибку снова — навсегда. Цена мягкого отказа — занятое место на диске,
 * которое видно в логе.
 */
export async function pruneReleases(
  executor: Executor,
  paths: ProjectPaths,
  onLog?: (line: string) => void,
): Promise<void> {
  const releases = await listReleases(executor, paths);
  const active = await currentRelease(executor, paths);
  const activeName = active?.split('/').at(-1);

  const toDelete = releases.filter((name) => name !== activeName).slice(KEEP_RELEASES - 1);
  for (const name of toDelete) {
    validatePath(name, 'release name');
    onLog?.(`Pruning old release ${name}`);
    const result = await executor.exec('rm', ['-rf', `${paths.releases}/${name}`], {
      allowNonZero: true,
    });
    if (result.exitCode !== 0) {
      onLog?.(
        `⚠ Could not prune ${name} (${(result.stderr || result.stdout).trim() || `exit ${result.exitCode}`}) — ` +
          `leftover from a release that was never handed back by the build user`,
      );
    }
  }
}
