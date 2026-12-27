import { shellQuote } from '../lib/executor/index.js';
import type { BuildRunner } from './deploy-pipeline.js';

/**
 * Framework build caches that must survive between releases.
 *
 * `buildCacheEnv` already keeps the package-manager caches in `shared/.cache`;
 * this module does the same for the cache a framework keeps for its own
 * expensive work — for Astro that is the optimized-image cache, and it is the
 * dominant cost of an image-heavy build (measured on Les-Mubles: 386 s CPU
 * cold vs ~14 s warm, the whole difference being one directory that lived in
 * `node_modules/` and died with every release).
 *
 * Astro's `cacheDir` has no env override (`astro/dist/core/config/schemas/
 * base.js` hardcodes `./node_modules/.astro` and never consults process.env),
 * so the pipeline symlinks the cache location into `shared/` instead: after
 * install, before build. The ordering is not negotiable — `npm ci` deletes
 * `node_modules` wholesale, so a link created before install would not
 * survive it.
 *
 * Executed through the BuildRunner, not the panel's executor: after
 * `takeBuildOwnership` the release tree is 0750 fd-<project> and the panel
 * cannot write inside it (see detectServiceInstall's doc for the same
 * constraint on reads). Running as the build user also settles ownership of
 * the shared cache dirs for free — whoever `mkdir -p`s them owns them, and
 * that must be the user who later writes the cache.
 */
export interface FrameworkCacheEntry {
  /** Framework key — the subdirectory name under the per-service cache root. */
  name: string;
  /** Directory whose existence after install marks the framework as present.
   *  Checked by the generated script, not by the panel: post-install the tree
   *  belongs to the build user, and `node_modules/<pkg>` is a fact the panel
   *  cannot see (0750) but the build user trivially can. */
  marker: string;
  /** Cache path relative to appDir that should live in `shared/` instead.
   *  NOT always under node_modules — Next.js keeps `.next/cache` in the app
   *  root, which is why this is data, not an assumption in the code. */
  cachePath: string;
}

export const FRAMEWORK_CACHES: readonly FrameworkCacheEntry[] = [
  // assets/ only, NOT the whole .astro/: data-store.json next to it is the
  // content-layer store describing THIS commit's collections. Sharing it
  // between releases makes one commit's store visible to the next build for
  // zero gain — it is kilobytes and re-derived for free. assets/ is pure
  // derived data, safe to share across commits.
  { name: 'astro', marker: 'node_modules/astro', cachePath: 'node_modules/.astro/assets' },
  { name: 'vite', marker: 'node_modules/vite', cachePath: 'node_modules/.vite' },
  { name: 'next', marker: 'node_modules/next', cachePath: '.next/cache' },
  { name: 'nuxt', marker: 'node_modules/nuxt', cachePath: 'node_modules/.cache/nuxt' },
];

/** The cache only grows — every replaced image leaves its old variants behind
 *  forever. Above the cap the whole per-service cache is dropped and the next
 *  build refills it: one slow deploy beats an unbounded directory. */
export const FRAMEWORK_CACHE_MAX_MB = 500;

/** Per-service cache root: `<shared>/.cache/framework/<service>`. Per service,
 *  not per project — two Astro services in one repo share cache keys but not
 *  source images, so one shared image cache would be a correctness bug. */
export function frameworkCacheRoot(sharedCache: string, serviceName: string): string {
  return `${sharedCache}/framework/${serviceName}`;
}

/**
 * The shell script that prunes, reports and links — one script, one build-user
 * round trip. Relative paths resolve against appDir (the runner's cwd).
 */
export function frameworkCacheScript(
  cacheRoot: string,
  maxMb: number = FRAMEWORK_CACHE_MAX_MB,
): string {
  const root = shellQuote(cacheRoot);
  const lines = [
    `set -e`,
    `mkdir -p ${root}`,
    // du -sm, not -sh: the cap comparison needs a number, and a cache that
    // silently stops being measured is how it becomes unbounded.
    `size_mb=$(du -sm ${root} 2>/dev/null | cut -f1); [ -n "$size_mb" ] || size_mb=0`,
    `if [ "$size_mb" -gt ${maxMb} ]; then`,
    `  echo "Framework cache ${'$'}{size_mb} MB exceeds ${maxMb} MB cap - pruning (next build is cold)"`,
    `  rm -rf ${root}; mkdir -p ${root}; size_mb=0`,
    `fi`,
    `echo "Framework cache: ${'$'}{size_mb} MB in shared/"`,
  ];
  for (const { name, marker, cachePath } of FRAMEWORK_CACHES) {
    const target = shellQuote(`${cacheRoot}/${name}`);
    const link = shellQuote(cachePath);
    const parent = shellQuote(cachePath.split('/').slice(0, -1).join('/') || '.');
    lines.push(
      `if [ -d ${shellQuote(marker)} ]; then`,
      `  mkdir -p ${target}`,
      // Whatever the install left at the in-tree path is a cold cache the
      // symlink replaces; -rf also swallows a stale symlink from a previous
      // partial run.
      `  rm -rf ${link}`,
      `  mkdir -p ${parent}`,
      `  ln -sfn ${target} ${link}`,
      // One line per link that actually happened: a cache that silently stops
      // applying is how a 14-second build quietly becomes a 10-minute one.
      `  echo "Framework cache: ${name} -> shared (${cachePath})"`,
      `fi`,
    );
  }
  return lines.join('\n');
}

/** Link every present framework's cache into `shared/` — call between the
 *  install step and the build step, per service.
 *
 *  `signal` carries deploy cancellation. This step is fast, but it sits BETWEEN
 *  install and build — the two long ones — so a cancel that arrived during
 *  install must not be swallowed here by a command nobody can interrupt: an
 *  already-aborted signal rejects before anything is spawned (spawn.ts). */
export async function linkFrameworkCaches(
  run: BuildRunner,
  appDir: string,
  cacheRoot: string,
  onLog: (line: string) => void,
  opts: { signal?: AbortSignal; maxMb?: number } = {},
): Promise<void> {
  await run(frameworkCacheScript(cacheRoot, opts.maxMb ?? FRAMEWORK_CACHE_MAX_MB), {
    cwd: appDir,
    timeout: 60_000,
    onLog,
    signal: opts.signal,
  });
}
