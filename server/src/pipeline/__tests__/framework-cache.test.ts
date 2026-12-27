import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FRAMEWORK_CACHES, frameworkCacheRoot, frameworkCacheScript } from '../framework-cache.js';

// The framework's own build cache (Astro's optimized images first and
// foremost) lived in node_modules/ and died with every release — so the most
// expensive part of the build was paid in full on every deploy. These tests
// pin the shape of the fix: every cache path lands under the project's
// shared/ dir, per framework, per service.
describe('frameworkCacheRoot', () => {
  const sharedCache = '/srv/frostdeploy/site/shared/.cache';

  it('keeps the cache inside the project shared cache dir', () => {
    expect(frameworkCacheRoot(sharedCache, 'app')).toBe(
      '/srv/frostdeploy/site/shared/.cache/framework/app',
    );
  });

  it('gives two services two different directories', () => {
    // Two Astro services in one repo share cache keys but not source images —
    // one shared image cache would return service A's images from service B's
    // build, a correctness bug rather than a collision.
    const a = frameworkCacheRoot(sharedCache, 'site-a');
    const b = frameworkCacheRoot(sharedCache, 'site-b');
    expect(a).not.toBe(b);
    expect(a.startsWith(`${sharedCache}/framework/`)).toBe(true);
    expect(b.startsWith(`${sharedCache}/framework/`)).toBe(true);
  });
});

describe('FRAMEWORK_CACHES table', () => {
  it('covers the frameworks the plan names', () => {
    expect(FRAMEWORK_CACHES.map((f) => f.name)).toEqual(
      expect.arrayContaining(['astro', 'vite', 'next', 'nuxt']),
    );
  });

  it('gives each framework its own subdirectory name', () => {
    const names = FRAMEWORK_CACHES.map((f) => f.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('shares only assets/ for Astro, never the whole .astro/', () => {
    // node_modules/.astro/data-store.json is the content-layer store of ONE
    // commit; sharing it between releases leaks one commit's store into the
    // next build. Only the image cache (pure derived data) is shared.
    const astro = FRAMEWORK_CACHES.find((f) => f.name === 'astro')!;
    expect(astro.cachePath).toBe('node_modules/.astro/assets');
  });

  it('does not assume every cache lives under node_modules', () => {
    // Next.js keeps .next/cache in the app root — it survives npm ci but dies
    // with the release dir. The helper must treat the path as data.
    const next = FRAMEWORK_CACHES.find((f) => f.name === 'next')!;
    expect(next.cachePath).toBe('.next/cache');
    expect(next.cachePath.startsWith('node_modules/')).toBe(false);
  });
});

describe('frameworkCacheScript', () => {
  const root = '/srv/frostdeploy/site/shared/.cache/framework/app';
  const script = frameworkCacheScript(root);

  it('links every table entry to a target under the service cache root', () => {
    for (const { name, cachePath } of FRAMEWORK_CACHES) {
      expect(script).toContain(`ln -sfn '${root}/${name}' '${cachePath}'`);
    }
  });

  it('guards each link behind the framework marker, so absent frameworks get nothing', () => {
    for (const { marker } of FRAMEWORK_CACHES) {
      expect(script).toContain(`if [ -d '${marker}' ]`);
    }
  });

  it('logs one line per link that actually happened', () => {
    // A cache that silently stops applying is how a 14-second build quietly
    // becomes a 10-minute one again — the log line is the tripwire.
    for (const { name } of FRAMEWORK_CACHES) {
      expect(script).toContain(`Framework cache: ${name} -> shared`);
    }
  });

  it('prunes wholesale above the cap and reports the size either way', () => {
    expect(script).toContain('du -sm');
    expect(frameworkCacheScript(root, 750)).toContain('-gt 750');
    expect(script).toContain('MB in shared/');
  });
});

// The script with a REAL shell in a tmpdir — the same bash fd-run-build feeds
// it to. Pins the behaviors the string assertions above cannot: the symlink
// actually replaces a cold in-tree cache, and the cap actually empties the
// shared dir instead of only printing about it.
describe('frameworkCacheScript (functional)', () => {
  let dir: string; // stands in for appDir
  let cacheRoot: string; // stands in for <shared>/.cache/framework/app

  const sh = (script: string) =>
    execFileSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8' });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fd-fwcache-'));
    cacheRoot = join(dir, 'shared-cache');
    // Astro present, with the cold cache an install would leave behind.
    mkdirSync(join(dir, 'node_modules', 'astro'), { recursive: true });
    mkdirSync(join(dir, 'node_modules', '.astro', 'assets'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', '.astro', 'assets', 'stale'), 'x');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('replaces the cold in-tree cache with a symlink into the shared root', () => {
    const out = sh(frameworkCacheScript(cacheRoot));

    const link = join(dir, 'node_modules', '.astro', 'assets');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(join(cacheRoot, 'astro'))).toBe(true);
    // The stale pre-link file is gone — writes now land in shared/.
    expect(existsSync(join(cacheRoot, 'astro', 'stale'))).toBe(false);
    expect(out).toContain('Framework cache: astro -> shared');
    // Frameworks whose marker is absent got no link and no log line.
    expect(out).not.toContain('Framework cache: next -> shared');
    expect(existsSync(join(dir, '.next'))).toBe(false);
  });

  it('is idempotent: a second run keeps the same link and the cached files', () => {
    sh(frameworkCacheScript(cacheRoot));
    writeFileSync(join(cacheRoot, 'astro', 'img.webp'), 'img');

    sh(frameworkCacheScript(cacheRoot));

    const link = join(dir, 'node_modules', '.astro', 'assets');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    // The warm cache survived the re-link — this is the entire point.
    expect(existsSync(join(cacheRoot, 'astro', 'img.webp'))).toBe(true);
  });

  it('empties the shared cache above the cap, then relinks into the fresh root', () => {
    sh(frameworkCacheScript(cacheRoot));
    writeFileSync(join(cacheRoot, 'astro', 'img.webp'), 'img');

    // Cap 0 MB: du -sm rounds any non-empty dir up to 1 → over cap → prune.
    const out = sh(frameworkCacheScript(cacheRoot, 0));

    expect(out).toContain('pruning');
    expect(existsSync(join(cacheRoot, 'astro', 'img.webp'))).toBe(false);
    // After the prune the link still points at a (now empty) shared dir.
    const link = join(dir, 'node_modules', '.astro', 'assets');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(join(cacheRoot, 'astro'))).toBe(true);
  });
});
