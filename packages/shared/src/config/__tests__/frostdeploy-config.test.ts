import { describe, it, expect } from 'vitest';
import {
  assetRules,
  parseFrostdeployConfig,
  parseStoredAssets,
  resolveDeployConfig,
  serviceEntrySchema,
} from '../frostdeploy-config.js';

const cfg = (o: unknown) => parseFrostdeployConfig(JSON.stringify(o));

// Verbatim from spec §5.2 (comments stripped) — the canonical multiservice
// example (FNO-shaped: a node web service + a python worker bot).
const FNO_EXAMPLE_CONFIG = {
  $schema: 'https://frostdeploy.dev/schema/v1.json',
  services: [
    {
      name: 'web',
      runtime: 'node',
      role: 'web',
      rootDir: 'website',
      build: { command: 'npm run build', install: 'auto' },
      run: {
        command: 'node dist/server/entry.mjs',
        healthcheckPath: '/',
        env: { LOG_LEVEL: 'info' },
      },
      nodeVersion: '22',
      resources: { memMax: '1G', cpuQuota: '150%' },
    },
    {
      name: 'bot',
      runtime: 'python',
      role: 'worker',
      rootDir: 'telegram-bot',
      build: { install: 'auto' },
      run: { command: '.venv/bin/python bot.py', env: { PYTHONUNBUFFERED: '1' } },
      pythonVersion: '3.12',
      resources: { memMax: '256M' },
    },
  ],
};

describe('frostdeployConfigSchema — injection hardening (AUDIT T0.2/T0.3)', () => {
  it('accepts a normal config', () => {
    const c = cfg({
      kind: 'node',
      build: { output: 'dist' },
      run: { command: 'node x.mjs', healthcheckPath: '/health?ready=1' },
    });
    expect(c.build?.output).toBe('dist');
    expect(c.run?.healthcheckPath).toBe('/health?ready=1');
  });

  it.each(['/$(reboot)', '/health`id`', '/a;rm -rf /', '/a b', '/a|b'])(
    'rejects healthcheckPath with shell metacharacters: %s',
    (p) => {
      expect(() => cfg({ run: { command: 'x', healthcheckPath: p } })).toThrow(/validation failed/);
    },
  );

  it('allows query strings (& is safe — the URL is shell-quoted at runtime)', () => {
    expect(cfg({ run: { command: 'x', healthcheckPath: '/h?a=1&b=2' } }).run?.healthcheckPath).toBe(
      '/h?a=1&b=2',
    );
  });

  it('rejects a healthcheckPath that does not start with /', () => {
    expect(() => cfg({ run: { command: 'x', healthcheckPath: 'health' } })).toThrow();
  });

  it.each(['dist/$(x)', "dist';touch pwned;'", '../etc', 'out dir', 'a`b`'])(
    'rejects build.output with unsafe characters: %s',
    (o) => {
      expect(() => cfg({ build: { output: o } })).toThrow(/validation failed/);
    },
  );

  it('accepts nested but safe output dirs', () => {
    expect(cfg({ build: { output: 'build/client' } }).build?.output).toBe('build/client');
  });

  // DEP-F1, живой прогон 2026-09-03: у статики без шага сборки результат лежит
  // в корне репозитория, и сказать это было нечем — `.` не проходила проверку,
  // хотя `..` в ней нет. На этом стала недеплоимой собственная фикстура.
  it.each(['.', './', './dist'])('accepts the repo root and "./"-prefixed paths: %s', (o) => {
    expect(cfg({ build: { output: o } }).build?.output).toBe(o);
  });

  // Разрешение точки не должно приоткрыть обход каталогов и скрытые файлы.
  it.each(['..', '../etc', './../etc', 'a/../b', '.git', '.env', '/abs'])(
    'still rejects traversal and hidden paths: %s',
    (o) => {
      expect(() => cfg({ build: { output: o } })).toThrow(/validation failed/);
    },
  );

  it('the message names the rule, not a list of characters that are not there', () => {
    // Прежний текст на значении `.` перечислял «"..", пробелы и спецсимволы» —
    // ни одного из них в нём не было, и он уводил от настоящей причины.
    expect(() => cfg({ build: { output: '.git' } })).toThrow(/use "\." for the repo root/);
  });

  it('assets.root follows the same rule as build.output', () => {
    expect(cfg({ kind: 'node', assets: { root: '.', paths: ['/x/*'] } }).assets?.root).toBe('.');
    expect(() => cfg({ kind: 'node', assets: { root: '../x', paths: ['/x/*'] } })).toThrow();
  });
});

describe('runtime & role', () => {
  it('parses a python worker config', () => {
    const c = cfg({
      runtime: 'python',
      role: 'worker',
      build: { install: 'auto' },
      run: { command: '.venv/bin/python bot.py' },
    });
    expect(c.runtime).toBe('python');
    expect(c.role).toBe('worker');
  });

  it('defaults runtime from kind and role to web', () => {
    const resolved = resolveDeployConfig(
      { kind: 'node', buildCmd: null, startCmd: 'node x.js', outputDir: 'dist', rootDir: null },
      null,
    );
    expect(resolved.runtime).toBe('node');
    expect(resolved.role).toBe('web');
  });

  it('rejects role=worker with a healthcheckPath', () => {
    expect(() =>
      cfg({
        runtime: 'python',
        role: 'worker',
        run: { command: 'x', healthcheckPath: '/health' },
      }),
    ).toThrow(/worker.*healthcheck/i);
  });

  it('backward compat: kind switch from static to node preserves startCommand', () => {
    const resolved = resolveDeployConfig(
      { kind: 'static', buildCmd: null, startCmd: null, outputDir: 'dist', rootDir: null },
      { kind: 'node', run: { command: 'node server.js' } },
    );
    expect(resolved.runtime).toBe('node');
    expect(resolved.startCommand).toBe('node server.js');
  });

  // Task 1.7: the DB row (project.runtime/project.role) now sits between the
  // file and the kind-derived fallback in the precedence chain.
  it('DB runtime=python with no file resolves to python (panel-created project, no frostdeploy.json)', () => {
    const resolved = resolveDeployConfig(
      {
        kind: 'node',
        buildCmd: null,
        startCmd: '.venv/bin/python bot.py',
        outputDir: 'dist',
        rootDir: null,
        runtime: 'python',
        role: 'worker',
      },
      null,
    );
    expect(resolved.runtime).toBe('python');
    expect(resolved.role).toBe('worker');
  });

  it('file runtime beats DB runtime', () => {
    const resolved = resolveDeployConfig(
      {
        kind: 'node',
        buildCmd: null,
        startCmd: 'node x.js',
        outputDir: 'dist',
        rootDir: null,
        runtime: 'python',
        role: 'worker',
      },
      { runtime: 'node', role: 'web', run: { command: 'node x.js' } },
    );
    expect(resolved.runtime).toBe('node');
    expect(resolved.role).toBe('web');
  });

  it('falls back to kind-derived runtime when neither file nor DB pin one', () => {
    const resolved = resolveDeployConfig(
      {
        kind: 'static',
        buildCmd: null,
        startCmd: null,
        outputDir: 'dist',
        rootDir: null,
        runtime: null,
        role: null,
      },
      null,
    );
    expect(resolved.runtime).toBe('static');
    expect(resolved.role).toBe('web');
  });

  // Finding I1 (final whole-branch review): the 'npm run build' fallback must
  // only apply to runtime=node. A python project with no build.command in the
  // file and no project.buildCmd must resolve to buildCommand=null — the docs
  // (FROSTDEPLOY-JSON.md python example) promise no build step is needed, but
  // previously this fell through to 'npm run build' and broke the build step
  // in a directory with no package.json.
  it('python runtime with no build.command and no project.buildCmd resolves buildCommand=null (I1)', () => {
    const resolved = resolveDeployConfig(
      {
        kind: 'node',
        buildCmd: null,
        startCmd: '.venv/bin/python bot.py',
        outputDir: 'dist',
        rootDir: null,
        runtime: 'python',
        role: 'worker',
      },
      null,
    );
    expect(resolved.buildCommand).toBeNull();
  });

  // Backward-compat pin: node runtime keeps defaulting to 'npm run build' when
  // neither the file nor the project row specify a build command.
  it('node runtime with no build.command and no project.buildCmd still defaults to "npm run build"', () => {
    const resolved = resolveDeployConfig(
      {
        kind: 'node',
        buildCmd: null,
        startCmd: 'node x.js',
        outputDir: 'dist',
        rootDir: null,
        runtime: 'node',
        role: 'web',
      },
      null,
    );
    expect(resolved.buildCommand).toBe('npm run build');
  });
});

describe('install must be coherent with the runtime it resolves to (Task 1.5 FIX 1)', () => {
  it('rejects runtime=node with a python-only install value', () => {
    expect(() => cfg({ runtime: 'node', build: { install: 'pip' } })).toThrow(
      /install 'pip' is only valid for runtime 'python'/,
    );
  });

  it('rejects runtime=python with a node-only install value', () => {
    expect(() => cfg({ runtime: 'python', role: 'worker', build: { install: 'npm' } })).toThrow(
      /install 'npm' is not valid for runtime 'python'/,
    );
  });

  it('accepts runtime=python with a python install value', () => {
    const c = cfg({ runtime: 'python', role: 'worker', build: { install: 'uv' } });
    expect(c.build?.install).toBe('uv');
  });

  it('also rejects an incoherent install when only kind (not runtime) pins the effective runtime', () => {
    expect(() => cfg({ kind: 'node', build: { install: 'uv' } })).toThrow(
      /install 'uv' is only valid for runtime 'python'/,
    );
  });

  // Documented limitation: with neither `runtime` nor `kind` in the file, the
  // effective runtime depends on the project's DB row (unknowable here), so
  // an incoherent install value is NOT rejected at parse time — it degrades
  // to the silent 'auto' fallback downstream instead (toNodeInstallPreference/
  // toPythonInstallPreference).
  it('does NOT reject install:pip when the file pins neither runtime nor kind', () => {
    const c = cfg({ build: { install: 'pip' } });
    expect(c.build?.install).toBe('pip');
  });
});

describe('services[] (spec §5.2–5.3, Task 4)', () => {
  it('parses the FNO-shaped multiservice example (domains are panel-managed)', () => {
    const c = cfg(FNO_EXAMPLE_CONFIG);
    expect(c.services).toHaveLength(2);
    expect(c.services?.[0]).toMatchObject({
      name: 'web',
      runtime: 'node',
      role: 'web',
    });
    expect(c.services?.[1]).toMatchObject({
      name: 'bot',
      runtime: 'python',
      role: 'worker',
    });
  });

  it('serviceEntrySchema parses a single entry directly', () => {
    const result = serviceEntrySchema.parse({
      name: 'web',
      runtime: 'node',
      run: { command: 'node server.js' },
    });
    expect(result.name).toBe('web');
  });

  it('rejects services alongside top-level kind (mutually exclusive)', () => {
    expect(() =>
      cfg({
        kind: 'node',
        services: [{ name: 'web', runtime: 'node', run: { command: 'node x.js' } }],
      }),
    ).toThrow(/mutually exclusive|exclusive/i);
  });

  it('rejects services alongside top-level build', () => {
    expect(() =>
      cfg({
        build: { command: 'npm run build' },
        services: [{ name: 'web', runtime: 'node', run: { command: 'node x.js' } }],
      }),
    ).toThrow();
  });

  it('rejects services alongside top-level run', () => {
    expect(() =>
      cfg({
        run: { command: 'node x.js' },
        services: [{ name: 'web', runtime: 'node', run: { command: 'node x.js' } }],
      }),
    ).toThrow();
  });

  it('rejects services alongside top-level rootDir', () => {
    expect(() =>
      cfg({
        rootDir: 'app',
        services: [{ name: 'web', runtime: 'node', run: { command: 'node x.js' } }],
      }),
    ).toThrow();
  });

  it('rejects services alongside top-level runtime', () => {
    expect(() =>
      cfg({
        runtime: 'node',
        services: [{ name: 'web', runtime: 'node', run: { command: 'node x.js' } }],
      }),
    ).toThrow();
  });

  it('rejects services alongside top-level role', () => {
    expect(() =>
      cfg({
        role: 'web',
        services: [{ name: 'web', runtime: 'node', run: { command: 'node x.js' } }],
      }),
    ).toThrow();
  });

  it('rejects duplicate service names', () => {
    expect(() =>
      cfg({
        services: [
          { name: 'web', runtime: 'node', run: { command: 'node x.js' } },
          { name: 'web', runtime: 'python', role: 'worker', run: { command: 'python y.py' } },
        ],
      }),
    ).toThrow(/duplicate/i);
  });

  it('rejects an empty services array', () => {
    expect(() => cfg({ services: [] })).toThrow();
  });

  it('rejects more than 10 services', () => {
    const services = Array.from({ length: 11 }, (_, i) => ({
      name: `svc-${i}`,
      runtime: 'static' as const,
    }));
    expect(() => cfg({ services })).toThrow();
  });

  it('accepts exactly 10 services', () => {
    const services = Array.from({ length: 10 }, (_, i) => ({
      name: `svc-${i}`,
      runtime: 'static' as const,
    }));
    const c = cfg({ services });
    expect(c.services).toHaveLength(10);
  });

  it('rejects a service name with uppercase / invalid characters', () => {
    expect(() => cfg({ services: [{ name: 'Web', runtime: 'node' }] })).toThrow();
  });

  it('rejects a service name longer than 32 characters', () => {
    expect(() => cfg({ services: [{ name: 'a'.repeat(33), runtime: 'node' }] })).toThrow();
  });

  it('rejects a static service with a run block', () => {
    expect(() =>
      cfg({
        services: [
          { name: 'web', runtime: 'static', build: { output: 'dist' }, run: { command: 'x' } },
        ],
      }),
    ).toThrow();
  });

  it('accepts a static service without run', () => {
    const c = cfg({
      services: [{ name: 'web', runtime: 'static', build: { output: 'dist' } }],
    });
    expect(c.services?.[0]?.runtime).toBe('static');
  });

  it('rejects role:worker combined with runtime:static (does not silently ignore)', () => {
    expect(() => cfg({ services: [{ name: 'web', runtime: 'static', role: 'worker' }] })).toThrow();
  });

  it('requires run.command for a web (node) service', () => {
    expect(() => cfg({ services: [{ name: 'web', runtime: 'node', role: 'web' }] })).toThrow(
      /run\.command|command/i,
    );
  });

  it('requires run.command for a web (python) service', () => {
    expect(() => cfg({ services: [{ name: 'web', runtime: 'python', role: 'web' }] })).toThrow();
  });

  it('defaults role to web and still requires run.command for node', () => {
    expect(() => cfg({ services: [{ name: 'web', runtime: 'node' }] })).toThrow();
  });

  it('requires run.command for a worker service', () => {
    expect(() => cfg({ services: [{ name: 'bot', runtime: 'python', role: 'worker' }] })).toThrow(
      /run\.command|command/i,
    );
  });

  it('rejects a worker service with a domain', () => {
    expect(() =>
      cfg({
        services: [
          {
            name: 'bot',
            runtime: 'python',
            role: 'worker',
            run: { command: 'python bot.py' },
            domain: 'example.com',
          },
        ],
      }),
    ).toThrow(/worker.*domain|domain/i);
  });

  it('rejects a worker service with a healthcheckPath', () => {
    expect(() =>
      cfg({
        services: [
          {
            name: 'bot',
            runtime: 'python',
            role: 'worker',
            run: { command: 'python bot.py', healthcheckPath: '/health' },
          },
        ],
      }),
    ).toThrow(/worker.*healthcheck|healthcheck/i);
  });

  it('rejects a node service with a python-only install value', () => {
    expect(() =>
      cfg({
        services: [
          {
            name: 'web',
            runtime: 'node',
            build: { install: 'pip' },
            run: { command: 'node x.js' },
          },
        ],
      }),
    ).toThrow(/install 'pip' is only valid for runtime 'python'/);
  });

  it('rejects a python service with a node-only install value', () => {
    expect(() =>
      cfg({
        services: [
          {
            name: 'bot',
            runtime: 'python',
            role: 'worker',
            build: { install: 'npm' },
            run: { command: 'python bot.py' },
          },
        ],
      }),
    ).toThrow(/install 'npm' is not valid for runtime 'python'/);
  });

  it('accepts a static service with a node-family install value (frontend build)', () => {
    const c = cfg({
      services: [{ name: 'web', runtime: 'static', build: { install: 'pnpm', output: 'dist' } }],
    });
    expect(c.services?.[0]?.build?.install).toBe('pnpm');
  });

  it('rejects a service with an invalid resources.memMax', () => {
    expect(() =>
      cfg({
        services: [
          {
            name: 'web',
            runtime: 'node',
            run: { command: 'node x.js' },
            resources: { memMax: 'lots' },
          },
        ],
      }),
    ).toThrow();
  });

  it('rejects a service with an invalid resources.cpuQuota', () => {
    expect(() =>
      cfg({
        services: [
          {
            name: 'web',
            runtime: 'node',
            run: { command: 'node x.js' },
            resources: { cpuQuota: '150' },
          },
        ],
      }),
    ).toThrow();
  });

  it('rejects a service with a non-positive resources.limitNofile', () => {
    expect(() =>
      cfg({
        services: [
          {
            name: 'web',
            runtime: 'node',
            run: { command: 'node x.js' },
            resources: { limitNofile: 0 },
          },
        ],
      }),
    ).toThrow();
  });

  it('accepts valid resources', () => {
    const c = cfg({
      services: [
        {
          name: 'web',
          runtime: 'node',
          run: { command: 'node x.js' },
          resources: { memMax: '512M', cpuQuota: '150%', limitNofile: 4096 },
        },
      ],
    });
    expect(c.services?.[0]?.resources).toEqual({
      memMax: '512M',
      cpuQuota: '150%',
      limitNofile: 4096,
    });
  });

  it('rejects an invalid domain', () => {
    expect(() =>
      cfg({
        services: [
          { name: 'web', runtime: 'static', build: { output: 'dist' }, domain: 'not a domain!!' },
        ],
      }),
    ).toThrow();
  });

  it('rejects a domain with a numeric TLD (not alphabetic)', () => {
    expect(() =>
      cfg({
        services: [
          { name: 'web', runtime: 'static', build: { output: 'dist' }, domain: 'example.123' },
        ],
      }),
    ).toThrow(/alphabetic TLD/);
  });

  it('rejects even a valid service domain from repository config', () => {
    expect(() =>
      cfg({
        services: [
          { name: 'web', runtime: 'static', build: { output: 'dist' }, domain: 'example.com' },
        ],
      }),
    ).toThrow(/must be attached in the Freim Deploy panel/);
  });

  it('rejects a service entry without runtime (required field)', () => {
    expect(() =>
      cfg({
        services: [{ name: 'web', build: { output: 'dist' } }],
      }),
    ).toThrow();
  });

  it('rejects static service with python-only install (install-coherence violation)', () => {
    expect(() =>
      cfg({
        services: [
          {
            name: 'web',
            runtime: 'static',
            build: { install: 'pip', output: 'dist' },
          },
        ],
      }),
    ).toThrow(/install 'pip' is only valid for runtime 'python'/);
  });

  it('rejects unknown keys on a service entry (strict)', () => {
    expect(() =>
      cfg({
        services: [{ name: 'web', runtime: 'node', run: { command: 'x' }, bogus: true }],
      }),
    ).toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// `assets`: static files of a PROCESS service, served straight off disk by the
// web server instead of through the app. The point is the Cache-Control header
// — a node adapter serves its own build output with `max-age=0`, so a returning
// visitor re-downloads every hashed asset on every visit.
// ─────────────────────────────────────────────────────────────────────────────
describe('assets (static files of a node/python service)', () => {
  const withAssets = (assets: unknown) =>
    cfg({
      kind: 'node',
      build: { command: 'npm run build' },
      run: { command: 'node dist/server/entry.mjs' },
      assets,
    });

  it('parses the canonical Astro-hybrid block', () => {
    const c = withAssets({
      root: 'dist/client',
      paths: ['/_astro/*'],
      cacheControl: 'public, max-age=31536000, immutable',
      fallback: 'proxy',
    });
    expect(c.assets).toEqual({
      root: 'dist/client',
      paths: ['/_astro/*'],
      cacheControl: 'public, max-age=31536000, immutable',
      fallback: 'proxy',
    });
  });

  it('requires only root and paths — cacheControl/fallback are filled in at resolve time', () => {
    const c = withAssets({ root: 'dist/client', paths: ['/_astro/*'] });
    expect(c.assets).toEqual({ root: 'dist/client', paths: ['/_astro/*'] });
  });

  it('rejects an assets block without paths', () => {
    expect(() => withAssets({ root: 'dist/client' })).toThrow();
  });

  it('rejects an empty paths array', () => {
    expect(() => withAssets({ root: 'dist/client', paths: [] })).toThrow();
  });

  it('rejects a path matcher that does not start with /', () => {
    expect(() => withAssets({ root: 'dist/client', paths: ['_astro/*'] })).toThrow();
  });

  it('rejects a root that escapes the app dir', () => {
    expect(() => withAssets({ root: '../../etc', paths: ['/_astro/*'] })).toThrow();
  });

  it('rejects an absolute root (it is relative to rootDir)', () => {
    expect(() => withAssets({ root: '/etc/passwd', paths: ['/_astro/*'] })).toThrow();
  });

  // The value lands verbatim in a response header. A newline in it would let a
  // repo's config file append headers of its own choosing.
  it('rejects a cacheControl carrying a newline (header injection)', () => {
    expect(() =>
      withAssets({
        root: 'dist/client',
        paths: ['/_astro/*'],
        cacheControl: 'public\r\nX-Evil: 1',
      }),
    ).toThrow();
  });

  it('rejects an unknown fallback', () => {
    expect(() =>
      withAssets({ root: 'dist/client', paths: ['/_astro/*'], fallback: 'redirect' }),
    ).toThrow();
  });

  it('rejects unknown keys inside assets (strict)', () => {
    expect(() =>
      withAssets({ root: 'dist/client', paths: ['/_astro/*'], precompress: true }),
    ).toThrow();
  });

  // A static site is ALREADY served off disk by file_server — an assets block
  // there would be a silent no-op, so it is a loud error instead.
  it('rejects assets on a static service entry', () => {
    expect(() =>
      cfg({
        services: [
          {
            name: 'web',
            runtime: 'static',
            build: { output: 'dist' },
            assets: { root: 'dist', paths: ['/_astro/*'] },
          },
        ],
      }),
    ).toThrow(/already served from disk/);
  });

  it('rejects top-level assets when kind pins the project to static', () => {
    expect(() =>
      cfg({ kind: 'static', build: { output: 'dist' }, assets: { root: 'dist', paths: ['/x/*'] } }),
    ).toThrow(/already served from disk/);
  });

  // Same limitation as the install-coherence check: with neither `runtime` nor
  // `kind` in the file the effective runtime lives in the DB row and is
  // unknowable here. resolveDeployConfig drops it instead.
  it('does NOT reject assets when the file pins neither runtime nor kind', () => {
    const c = cfg({ assets: { root: 'dist/client', paths: ['/_astro/*'] } });
    expect(c.assets?.root).toBe('dist/client');
  });

  it('accepts assets on a node service entry', () => {
    const c = cfg({
      services: [
        {
          name: 'web',
          runtime: 'node',
          run: { command: 'node dist/server/entry.mjs' },
          assets: { root: 'dist/client', paths: ['/_astro/*'] },
        },
      ],
    });
    expect(c.services?.[0]?.assets?.root).toBe('dist/client');
  });
});

// §8.8: одного `cacheControl` на весь блок мало. Хешированная сборка
// (`/_astro/*`, шрифты) хочет год + immutable, а нехешированная статика из
// `public/` (`/images/*`, логотипы, OG-карточки) — недели со
// stale-while-revalidate: подменённая картинка иначе застревает в кэшах
// браузеров на год.
describe('assets.rules[] — разный Cache-Control на разные пути (§8.8)', () => {
  const withAssets = (assets: unknown) =>
    cfg({
      kind: 'node',
      build: { command: 'npm run build' },
      run: { command: 'node dist/server/entry.mjs' },
      assets,
    });

  it('принимает rules[] рядом с общим root', () => {
    const c = withAssets({
      root: 'dist/client',
      rules: [
        { paths: ['/_astro/*', '/fonts/*'], cacheControl: 'public, max-age=31536000, immutable' },
        { paths: ['/images/*'], cacheControl: 'public, max-age=2592000' },
      ],
    });
    expect(c.assets?.rules).toHaveLength(2);
  });

  it('принимает paths вместе с rules[] — так выглядит уже разрешённый блок из БД', () => {
    const c = withAssets({
      root: 'dist/client',
      paths: ['/_astro/*'],
      cacheControl: 'public, max-age=31536000, immutable',
      fallback: 'proxy',
      rules: [{ paths: ['/images/*'], cacheControl: 'public, max-age=2592000', fallback: 'proxy' }],
    });
    expect(c.assets?.paths).toEqual(['/_astro/*']);
    expect(c.assets?.rules).toHaveLength(1);
  });

  it('отвергает блок без paths и без rules', () => {
    expect(() => withAssets({ root: 'dist/client' })).toThrow(/paths.*rules|rules.*paths/i);
  });

  it('отвергает пустой rules[]', () => {
    expect(() => withAssets({ root: 'dist/client', rules: [] })).toThrow();
  });

  it('отвергает правило без paths', () => {
    expect(() =>
      withAssets({ root: 'dist/client', rules: [{ cacheControl: 'public, max-age=60' }] }),
    ).toThrow();
  });

  it('отвергает cacheControl с переводом строки внутри правила (инъекция заголовка)', () => {
    expect(() =>
      withAssets({
        root: 'dist/client',
        rules: [{ paths: ['/images/*'], cacheControl: 'public\r\nX-Evil: 1' }],
      }),
    ).toThrow();
  });

  it('отвергает один и тот же матчер в двух правилах — иначе побеждает порядок молча', () => {
    expect(() =>
      withAssets({
        root: 'dist/client',
        paths: ['/images/*'],
        rules: [{ paths: ['/images/*'], cacheControl: 'public, max-age=60' }],
      }),
    ).toThrow(/duplicate/i);
  });

  it('держит общий потолок в 20 матчеров на весь блок', () => {
    const many = Array.from({ length: 11 }, (_, i) => `/a${i}/*`);
    expect(() =>
      withAssets({ root: 'dist/client', paths: many, rules: [{ paths: many }] }),
    ).toThrow(/20/);
  });
});

describe('resolveDeployConfig — assets.rules[] (§8.8)', () => {
  const nodeDefaults = {
    kind: 'node' as const,
    buildCmd: null,
    startCmd: 'node server.js',
    outputDir: null,
    rootDir: null,
  };
  const resolve = (assets: unknown) =>
    resolveDeployConfig(
      nodeDefaults,
      cfg({ kind: 'node', run: { command: 'node server.js' }, assets }),
    ).assets;

  // Обратная совместимость: блок с одним правилом разрешается ровно в ту же
  // форму, что и до §8.8, — байт-в-байт, включая ОТСУТСТВИЕ ключа `rules`.
  // На этом висит колонка `services.static_assets` и frozen-проверки рендера.
  it('блок из одного правила не отращивает ключ rules', () => {
    const r = resolve({ root: 'dist/client', paths: ['/_astro/*'] });
    expect(r).toEqual({
      root: 'dist/client',
      paths: ['/_astro/*'],
      cacheControl: 'public, max-age=31536000, immutable',
      fallback: 'proxy',
    });
    expect(Object.keys(r!)).not.toContain('rules');
  });

  it('первое правило переезжает наверх, остальные — в rules[]', () => {
    const r = resolve({
      root: 'dist/client',
      rules: [
        { paths: ['/_astro/*'] },
        { paths: ['/images/*'], cacheControl: 'public, max-age=2592000', fallback: '404' },
      ],
    });
    expect(r).toEqual({
      root: 'dist/client',
      paths: ['/_astro/*'],
      cacheControl: 'public, max-age=31536000, immutable',
      fallback: 'proxy',
      rules: [{ paths: ['/images/*'], cacheControl: 'public, max-age=2592000', fallback: '404' }],
    });
  });

  it('правило без своих cacheControl/fallback наследует блочные, а не дефолт', () => {
    const r = resolve({
      root: 'dist/client',
      cacheControl: 'public, max-age=600',
      fallback: '404',
      rules: [{ paths: ['/_astro/*'] }, { paths: ['/images/*'] }],
    });
    expect(r!.cacheControl).toBe('public, max-age=600');
    expect(r!.rules).toEqual([
      { paths: ['/images/*'], cacheControl: 'public, max-age=600', fallback: '404' },
    ]);
  });

  it('assetRules собирает все правила в порядке файла', () => {
    const r = resolve({
      root: 'dist/client',
      paths: ['/_astro/*'],
      rules: [{ paths: ['/images/*'], cacheControl: 'public, max-age=2592000' }],
    });
    expect(assetRules(r!).map((g) => g.paths)).toEqual([['/_astro/*'], ['/images/*']]);
  });

  it('разрешённый блок с rules[] переживает круг через БД', () => {
    const r = resolve({
      root: 'dist/client',
      paths: ['/_astro/*'],
      rules: [{ paths: ['/images/*'], cacheControl: 'public, max-age=2592000' }],
    });
    expect(parseStoredAssets(JSON.stringify(r))).toEqual(r);
  });
});

describe('resolveDeployConfig — assets', () => {
  const nodeDefaults = {
    kind: 'node' as const,
    buildCmd: null,
    startCmd: 'node server.js',
    outputDir: null,
    rootDir: null,
  };

  it('fills in the immutable-cache default and fallback=proxy', () => {
    const r = resolveDeployConfig(
      nodeDefaults,
      cfg({
        kind: 'node',
        run: { command: 'node server.js' },
        assets: { root: 'dist/client', paths: ['/_astro/*'] },
      }),
    );
    expect(r.assets).toEqual({
      root: 'dist/client',
      paths: ['/_astro/*'],
      cacheControl: 'public, max-age=31536000, immutable',
      fallback: 'proxy',
    });
  });

  it('keeps an explicit cacheControl and fallback', () => {
    const r = resolveDeployConfig(
      nodeDefaults,
      cfg({
        kind: 'node',
        run: { command: 'node server.js' },
        assets: {
          root: 'dist/client',
          paths: ['/_astro/*', '/favicon.ico'],
          cacheControl: 'public, max-age=600',
          fallback: '404',
        },
      }),
    );
    expect(r.assets).toEqual({
      root: 'dist/client',
      paths: ['/_astro/*', '/favicon.ico'],
      cacheControl: 'public, max-age=600',
      fallback: '404',
    });
  });

  it('is null when the file declares no assets', () => {
    const r = resolveDeployConfig(
      nodeDefaults,
      cfg({ kind: 'node', run: { command: 'node server.js' } }),
    );
    expect(r.assets).toBeNull();
  });

  it('is null with no file at all', () => {
    expect(resolveDeployConfig(nodeDefaults, null).assets).toBeNull();
  });

  // The schema cannot catch this case (effective runtime lives in the DB row),
  // so the resolver is what keeps a static project from carrying an assets
  // block into the rendered config.
  it('drops assets when the project resolves to static', () => {
    const r = resolveDeployConfig(
      { kind: 'static', buildCmd: null, startCmd: null, outputDir: 'dist', rootDir: null },
      cfg({ assets: { root: 'dist/client', paths: ['/_astro/*'] } }),
    );
    expect(r.assets).toBeNull();
  });
});

describe('parseStoredAssets (what Caddy rendering reads back from the DB)', () => {
  it('round-trips a resolved block', () => {
    const stored = JSON.stringify({
      root: 'dist/client',
      paths: ['/_astro/*'],
      cacheControl: 'public, max-age=31536000, immutable',
      fallback: 'proxy',
    });
    expect(parseStoredAssets(stored)).toEqual({
      root: 'dist/client',
      paths: ['/_astro/*'],
      cacheControl: 'public, max-age=31536000, immutable',
      fallback: 'proxy',
    });
  });

  it('returns null for null/empty', () => {
    expect(parseStoredAssets(null)).toBeNull();
    expect(parseStoredAssets('')).toBeNull();
  });

  // Routing must never fall over because one row holds junk: the site keeps
  // serving through Node, it just loses the disk shortcut.
  it('returns null for malformed JSON instead of throwing', () => {
    expect(parseStoredAssets('{not json')).toBeNull();
  });

  it('returns null for a row that fails the schema (hand-edited DB)', () => {
    expect(parseStoredAssets(JSON.stringify({ root: '../etc', paths: ['/x/*'] }))).toBeNull();
    expect(
      parseStoredAssets(JSON.stringify({ root: 'dist', paths: ['/x/*'], cacheControl: 'a\nb' })),
    ).toBeNull();
  });
});

// `run.migrate` — шелл-команда миграции БД (дизайн-спека §3.1). Живёт в файле,
// а не в панели, потому что едет в том же коммите, что и код схемы.
describe('run.migrate (миграция БД объявляется в файле)', () => {
  it('accepts run.migrate on a services[] entry', () => {
    const c = cfg({
      services: [
        {
          name: 'api',
          runtime: 'node',
          run: { command: 'node dist/index.js', migrate: 'node dist/migrate.js' },
        },
      ],
    });
    expect(c.services?.[0]?.run?.migrate).toBe('node dist/migrate.js');
  });

  it('accepts run.migrate on the top-level (legacy) run block', () => {
    const c = cfg({
      kind: 'node',
      run: { command: 'node dist/index.js', migrate: 'npm run db:migrate' },
    });
    expect(c.run?.migrate).toBe('npm run db:migrate');
  });

  it('parses an entry directly through serviceEntrySchema', () => {
    const parsed = serviceEntrySchema.parse({
      name: 'api',
      runtime: 'python',
      run: { command: '.venv/bin/python app.py', migrate: '.venv/bin/alembic upgrade head' },
    });
    expect(parsed.run?.migrate).toBe('.venv/bin/alembic upgrade head');
  });

  it('rejects an empty run.migrate (a blank command is a typo, not "no migration")', () => {
    expect(() =>
      cfg({
        services: [{ name: 'api', runtime: 'node', run: { command: 'node x.js', migrate: '' } }],
      }),
    ).toThrow(/validation failed/);
  });

  it('run.migrate is optional — a service without it still parses', () => {
    const c = cfg({
      services: [{ name: 'api', runtime: 'node', run: { command: 'node dist/index.js' } }],
    });
    expect(c.services?.[0]?.run?.migrate).toBeUndefined();
  });

  // Регресс-замок: новое поле в общем `runSchema` не должно было приоткрыть
  // блок `run` статике — у неё нет процесса, мигрировать нечем и некому.
  it('still rejects a run block on a static service entry', () => {
    expect(() =>
      cfg({ services: [{ name: 'site', runtime: 'static', run: { migrate: 'node m.js' } }] }),
    ).toThrow(/'run' is not allowed/);
  });
});

describe('resolveDeployConfig — migrateCommand (legacy)', () => {
  const nodeDefaults = {
    kind: 'node' as const,
    buildCmd: null,
    startCmd: 'node server.js',
    outputDir: null,
    rootDir: null,
  };

  it('takes the command from the top-level run block', () => {
    const r = resolveDeployConfig(
      nodeDefaults,
      cfg({ kind: 'node', run: { command: 'node server.js', migrate: 'node dist/migrate.js' } }),
    );
    expect(r.migrateCommand).toBe('node dist/migrate.js');
  });

  it('is null when the file declares no migrate', () => {
    const r = resolveDeployConfig(
      nodeDefaults,
      cfg({ kind: 'node', run: { command: 'node server.js' } }),
    );
    expect(r.migrateCommand).toBeNull();
  });

  // Источник только файл: колонки в БД нет, project.defaults подставить нечего.
  it('is null with no file at all', () => {
    expect(resolveDeployConfig(nodeDefaults, null).migrateCommand).toBeNull();
  });
});
