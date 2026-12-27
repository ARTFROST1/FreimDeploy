import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectServicesInDir,
  detectFrameworkWithConfig,
  detectServicesWithConfig,
  fsRepoReader,
} from '../detector-service.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fd-detect-services-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(relPath: string, content: string) {
  const full = join(dir, relPath);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
}

const ASTRO_PKG = JSON.stringify({
  name: 'website',
  dependencies: { astro: '^4.0.0' },
});

const FASTAPI_REQUIREMENTS = 'fastapi==0.111.0\nuvicorn[standard]>=0.30\n';
const AIOGRAM_REQUIREMENTS = 'aiogram==3.4.1\n# a comment\npython-dotenv>=1.0\n';

describe('detectServicesInDir', () => {
  it('returns [] for an empty repo (no manifests anywhere)', async () => {
    expect(await detectServicesInDir(fsRepoReader(dir))).toEqual([]);
  });

  it('detects a single node repo at the root as one "app" service', async () => {
    write('package.json', ASTRO_PKG);
    write('astro.config.mjs', `export default defineConfig({ output: 'static' });`);

    const result = await detectServicesInDir(fsRepoReader(dir));
    expect(result).toEqual([
      {
        name: 'app',
        runtime: 'static',
        role: 'web',
        rootDir: null,
        buildCmd: 'npm run build',
        startCmd: null,
        outputDir: 'dist',
        framework: 'astro-static',
      },
    ]);
  });

  it('detects a single python fastapi repo at the root as one python-web "app" service', async () => {
    write('requirements.txt', FASTAPI_REQUIREMENTS);
    write('main.py', 'app = None\n');

    const result = await detectServicesInDir(fsRepoReader(dir));
    expect(result).toEqual([
      {
        name: 'app',
        runtime: 'python',
        role: 'web',
        rootDir: null,
        buildCmd: null,
        startCmd: '.venv/bin/python main.py',
        outputDir: null,
      },
    ]);
  });

  it('detects an FNO-shaped monorepo: node-web website + python-worker telegram-bot', async () => {
    write('website/package.json', ASTRO_PKG);
    write('website/astro.config.mjs', `export default defineConfig({ output: 'static' });`);
    write('telegram-bot/requirements.txt', AIOGRAM_REQUIREMENTS);
    write('telegram-bot/bot.py', 'print("hi")\n');

    const result = await detectServicesInDir(fsRepoReader(dir));
    // Ordered by role/runtime priority, not directory-name alphabetics: the
    // wizard locks row 0 in as the project's primary service, so a web
    // service must sort ahead of a worker even though 'telegram-bot' < 'website'
    // alphabetically — otherwise the python bot gets locked in as "the
    // project" instead of the website.
    expect(result).toEqual([
      {
        name: 'website',
        runtime: 'static',
        role: 'web',
        rootDir: 'website',
        buildCmd: 'npm run build',
        startCmd: null,
        outputDir: 'dist',
        framework: 'astro-static',
      },
      {
        name: 'telegram-bot',
        runtime: 'python',
        role: 'worker',
        rootDir: 'telegram-bot',
        buildCmd: null,
        startCmd: '.venv/bin/python bot.py',
        outputDir: null,
      },
    ]);
  });

  it('worker role for unknown python dependencies (no web framework marker)', async () => {
    write('worker/requirements.txt', 'celery==5.3\nredis>=5.0\n');
    write('worker/main.py', '');
    write('other/package.json', ASTRO_PKG); // second candidate so worker/ isn't collapsed to root 'app'

    const result = await detectServicesInDir(fsRepoReader(dir));
    const worker = result.find((s) => s.name === 'worker');
    expect(worker?.role).toBe('worker');
    expect(worker?.runtime).toBe('python');
  });

  it('web role when pyproject.toml [project] dependencies include a web framework', async () => {
    write(
      'api/pyproject.toml',
      `[project]\nname = "api"\ndependencies = [\n  "flask>=3.0",\n  "gunicorn",\n]\n`,
    );
    write('api/app.py', '');
    write('other/package.json', ASTRO_PKG);

    const result = await detectServicesInDir(fsRepoReader(dir));
    const api = result.find((s) => s.name === 'api');
    expect(api?.role).toBe('web');
    expect(api?.runtime).toBe('python');
    expect(api?.startCmd).toBe('.venv/bin/python app.py');
  });

  it('skips node_modules, .git and other hidden directories', async () => {
    write('website/package.json', ASTRO_PKG);
    write('node_modules/some-pkg/package.json', '{}');
    write('.git/HEAD', 'ref: refs/heads/main\n');
    write('.hidden/package.json', '{}');

    const result = await detectServicesInDir(fsRepoReader(dir));
    expect(result.map((s) => s.name).sort()).toEqual(['website']);
  });

  it('sanitizes a directory name into a valid service name', async () => {
    write('My_Bot!!/requirements.txt', 'flask\n');
    write('My_Bot!!/app.py', '');
    write('other/package.json', ASTRO_PKG);

    const result = await detectServicesInDir(fsRepoReader(dir));
    const sanitized = result.find((s) => s.rootDir === 'My_Bot!!');
    expect(sanitized).toBeDefined();
    expect(sanitized?.name).toMatch(/^[a-z0-9][a-z0-9-]*$/);
    expect(sanitized?.name.length).toBeLessThanOrEqual(32);
  });

  it('includes the root as its own "app" candidate when the root also has a manifest alongside subdirs', async () => {
    write('package.json', ASTRO_PKG);
    write('astro.config.mjs', `export default defineConfig({ output: 'static' });`);
    write('telegram-bot/requirements.txt', AIOGRAM_REQUIREMENTS);
    write('telegram-bot/bot.py', '');

    const result = await detectServicesInDir(fsRepoReader(dir));
    expect(result.map((s) => s.name).sort()).toEqual(['app', 'telegram-bot']);
    expect(result.find((s) => s.name === 'app')?.rootDir).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Task 2: frostdeploy.json is the highest-priority detection source
// ---------------------------------------------------------------------------

describe('detectFrameworkWithConfig — frostdeploy.json overlay', () => {
  it('Les-Mubles shape: root frostdeploy.json {kind:static, rootDir:website}, no root manifest, website/ is an Astro static project', async () => {
    write('frostdeploy.json', JSON.stringify({ kind: 'static', rootDir: 'website' }));
    write('website/package.json', ASTRO_PKG);
    write('website/astro.config.mjs', `export default defineConfig({ output: 'static' });`);

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    // The website dir carries a real, detectable Astro project — tree
    // detection did NOT hit its fallback, so kind:'static' has nothing to
    // override; the actual finding stands.
    expect(result.framework).toBe('astro-static');
    expect(result.sources.framework).toBe('detected');
    expect(result.rootDir).toBe('website');
    expect(result.sources.rootDir).toBe('frostdeploy.json');
    expect(result.nothingDetected).toBe(false);
    expect(result.configWarning).toBeNull();
  });

  it('file-declared kind + run beat an empty tree (nothing to detect)', async () => {
    write('frostdeploy.json', JSON.stringify({ kind: 'node', run: { command: 'node server.js' } }));

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.startCmd).toBe('node server.js');
    expect(result.sources.startCmd).toBe('frostdeploy.json');
    // No generic "plain node" framework key exists in FRAMEWORKS (every entry
    // besides 'static' is a specific guess this code has no evidence for) —
    // the 'static' placeholder is kept, and since the framework value itself
    // didn't change, its source stays 'fallback', not 'frostdeploy.json'.
    expect(result.framework).toBe('static');
    expect(result.sources.framework).toBe('fallback');
    // The file declared kind + run — nothingDetected must not be true even
    // though the tree itself had nothing.
    expect(result.nothingDetected).toBe(false);
    expect(result.configWarning).toBeNull();
  });

  it('file-declared kind:static overrides the framework only when the tree found nothing', async () => {
    write('frostdeploy.json', JSON.stringify({ kind: 'static' }));

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.framework).toBe('static');
    expect(result.sources.framework).toBe('frostdeploy.json');
  });

  it('a user-supplied rootDir wins over file.rootDir', async () => {
    write('frostdeploy.json', JSON.stringify({ rootDir: 'website' }));
    write('app/package.json', ASTRO_PKG);
    write('app/astro.config.mjs', `export default defineConfig({ output: 'static' });`);

    const result = await detectFrameworkWithConfig(fsRepoReader(dir), 'app');

    expect(result.rootDir).toBe('app');
    expect(result.sources.rootDir).toBe('user');
    expect(result.framework).toBe('astro-static');
  });

  it('explicit build.command: null (no build step) survives the overlay as null, not dropped to a default', async () => {
    write('frostdeploy.json', JSON.stringify({ kind: 'static', build: { command: null } }));

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.buildCmd).toBeNull();
    expect(result.sources.buildCmd).toBe('frostdeploy.json');
  });

  it('malformed JSON does not fail detection — configWarning carries the parser message', async () => {
    write('frostdeploy.json', '{ not valid json');

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.configWarning).toBeTruthy();
    expect(result.configWarning).toContain('not valid JSON');
    // Falls through to guessing exactly as if the file were absent.
    expect(result.framework).toBe('static');
    expect(result.nothingDetected).toBe(true);
  });

  it('schema-invalid frostdeploy.json does not fail detection — configWarning carries the validation message', async () => {
    write('frostdeploy.json', JSON.stringify({ kind: 'not-a-real-kind' }));

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.configWarning).toBeTruthy();
    expect(result.configWarning).toContain('validation failed');
    expect(result.framework).toBe('static');
  });

  it('empty repo (no file, no manifests) — nothingDetected true, static fallback', async () => {
    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.framework).toBe('static');
    expect(result.sources.framework).toBe('fallback');
    expect(result.nothingDetected).toBe(true);
    expect(result.configWarning).toBeNull();
    expect(result.rootDir).toBeNull();
    expect(result.sources.rootDir).toBeNull();
  });
});

/**
 * Дефект B1 живого деплоя InstaSlider (2026-09-01). `/detect` смотрел только на
 * ВЕРХНЕУРОВНЕВЫЕ поля `frostdeploy.json` (`kind`/`runtime`/`role`/`build`/`run`),
 * а они с `services[]` взаимоисключающи по схеме — то есть для мультисервисного
 * репозитория файл всегда выглядел «молчащим», и шаг 1 мастера отвечал эвристикой
 * по корню: pnpm-воркспейс без фреймворка → «Статический сайт. Файлы отдаёт Caddy:
 * процесса и порта нет. Build: npm run build». Владелец видит на первом же экране
 * неправду о своём проекте, хотя файл в репозитории отвечает точно.
 *
 * Правило то же, что у деплоя: показываем PRIMARY-сервис (`pickPrimaryOf` —
 * первый `web`/`static` в `services[]`), потому что именно его настройки
 * зеркалит строка проекта и именно он получает платформенный адрес.
 */
describe('detectFrameworkWithConfig — services[] в файле (B1)', () => {
  const MONOREPO_CONFIG = {
    services: [
      {
        name: 'web',
        runtime: 'node',
        build: { command: 'pnpm --filter web build' },
        run: { command: 'pnpm --filter web start', healthcheckPath: '/' },
      },
      {
        name: 'api',
        runtime: 'node',
        build: { command: 'pnpm --filter api build' },
        run: { command: 'node apps/api/dist/index.js' },
      },
      {
        name: 'worker',
        runtime: 'node',
        role: 'worker',
        build: { command: null },
        run: { command: 'node apps/worker/dist/index.js' },
      },
    ],
  };

  it('называет тип проекта по primary-сервису файла, а не эвристикой по корню', async () => {
    // Корень pnpm-воркспейса: package.json есть, фреймворка нет — ровно та
    // почва, на которой эвристика отвечала «статический сайт».
    write('package.json', JSON.stringify({ name: 'monorepo', packageManager: 'pnpm@9.15.5' }));
    write('pnpm-workspace.yaml', "packages:\n  - 'apps/*'\n");
    write('frostdeploy.json', JSON.stringify(MONOREPO_CONFIG));

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.runtime).toBe('node');
    expect(result.role).toBe('web');
    expect(result.sources.runtime).toBe('frostdeploy.json');
    expect(result.sources.role).toBe('frostdeploy.json');
    expect(result.buildCmd).toBe('pnpm --filter web build');
    expect(result.startCmd).toBe('pnpm --filter web start');
    expect(result.sources.buildCmd).toBe('frostdeploy.json');
    expect(result.sources.startCmd).toBe('frostdeploy.json');
    // Файл объявил топологию — «мы ничего не нашли» тут неправда.
    expect(result.nothingDetected).toBe(false);
    expect(result.configWarning).toBeNull();
  });

  it('primary — первый web/static, а не первый в списке (worker главным не станет)', async () => {
    write(
      'frostdeploy.json',
      JSON.stringify({
        services: [
          {
            name: 'worker',
            runtime: 'node',
            role: 'worker',
            build: { command: null },
            run: { command: 'node worker.js' },
          },
          {
            name: 'site',
            runtime: 'static',
            rootDir: 'apps/site',
            build: { command: 'npm run build', output: 'dist' },
          },
        ],
      }),
    );

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.runtime).toBe('static');
    expect(result.role).toBe('web');
    expect(result.buildCmd).toBe('npm run build');
    expect(result.outputDir).toBe('dist');
    // rootDir primary-сервиса — тот каталог, к которому относятся показанные
    // команды; мастер подставляет его в поле «Root Directory».
    expect(result.rootDir).toBe('apps/site');
    expect(result.sources.rootDir).toBe('frostdeploy.json');
  });

  it('проект из одних воркеров — primary всё равно первый сервис файла', async () => {
    write(
      'frostdeploy.json',
      JSON.stringify({
        services: [
          {
            name: 'worker',
            runtime: 'python',
            role: 'worker',
            build: { command: null },
            run: { command: 'python -m bot' },
          },
          {
            name: 'worker-2',
            runtime: 'node',
            role: 'worker',
            build: { command: null },
            run: { command: 'node w.js' },
          },
        ],
      }),
    );

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.runtime).toBe('python');
    expect(result.role).toBe('worker');
    expect(result.startCmd).toBe('python -m bot');
  });

  it('rootDir, введённый владельцем, по-прежнему главнее файла', async () => {
    write('frostdeploy.json', JSON.stringify(MONOREPO_CONFIG));
    write('apps/site/package.json', JSON.stringify({ dependencies: { astro: '^4.0.0' } }));

    const result = await detectFrameworkWithConfig(fsRepoReader(dir), 'apps/site');

    expect(result.rootDir).toBe('apps/site');
    expect(result.sources.rootDir).toBe('user');
    // Тип по-прежнему из файла — руками введён КАТАЛОГ, а не топология.
    expect(result.runtime).toBe('node');
    expect(result.sources.runtime).toBe('frostdeploy.json');
  });
});

describe('detectServicesWithConfig — services[] declared in frostdeploy.json', () => {
  it('builds file-driven DetectedService entries, preserving name/order, fromConfig true', async () => {
    // 'api' deliberately omits build.command: the schema REQUIRES run.command
    // for a non-static entry (there's no project-row fallback per service, so
    // it can't be left implicit the way the legacy top-level field can) — the
    // gap this exercises is buildCmd/outputDir, filled in from a tree scan
    // scoped to the entry's own rootDir.
    write(
      'frostdeploy.json',
      JSON.stringify({
        services: [
          {
            name: 'website',
            runtime: 'static',
            build: { command: 'npm run build', output: 'dist' },
          },
          { name: 'api', runtime: 'node', rootDir: 'api', run: { command: 'node server.js' } },
        ],
      }),
    );
    write('api/package.json', JSON.stringify({ dependencies: { next: '^14.0.0' } }));

    const result = await detectServicesWithConfig(fsRepoReader(dir));

    expect(result.map((s) => s.name)).toEqual(['website', 'api']);
    expect(result.every((s) => s.fromConfig)).toBe(true);

    // 'website' fully describes itself (static + build.command + build.output)
    // — no tree scan needed, values come straight from the file.
    expect(result[0]).toMatchObject({
      runtime: 'static',
      role: 'web',
      rootDir: null,
      buildCmd: 'npm run build',
      outputDir: 'dist',
      startCmd: null,
    });

    // 'api' declares run.command (file wins for startCmd) but not
    // build.command/build.output — those come from the Next.js project a
    // tree scan of 'api/' finds.
    expect(result[1]).toMatchObject({
      runtime: 'node',
      role: 'web',
      rootDir: 'api',
      startCmd: 'node server.js',
      buildCmd: 'npm run build',
      outputDir: '.next',
    });
  });

  it('falls through to the tree scan when the file has no services[]', async () => {
    write('frostdeploy.json', JSON.stringify({ kind: 'static' }));
    write('package.json', ASTRO_PKG);
    write('astro.config.mjs', `export default defineConfig({ output: 'static' });`);

    const result = await detectServicesWithConfig(fsRepoReader(dir));

    expect(result).toEqual([
      {
        name: 'app',
        runtime: 'static',
        role: 'web',
        rootDir: null,
        buildCmd: 'npm run build',
        startCmd: null,
        outputDir: 'dist',
        framework: 'astro-static',
      },
    ]);
  });

  it('falls through to the tree scan when frostdeploy.json is malformed', async () => {
    write('frostdeploy.json', '{ not valid json');
    write('package.json', ASTRO_PKG);
    write('astro.config.mjs', `export default defineConfig({ output: 'static' });`);

    const result = await detectServicesWithConfig(fsRepoReader(dir));

    expect(result).toHaveLength(1);
    expect(result[0]?.fromConfig).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// F-13: runtime/role must survive the trip from frostdeploy.json to the wizard
// ---------------------------------------------------------------------------

describe('detectFrameworkWithConfig — runtime/role (F-13)', () => {
  it('fd-test-worker shape: file-declared runtime:node + role:worker reach the result', async () => {
    // The live QA repo (https://github.com/ARTFROST1/fd-test-worker): a plain
    // node worker — no framework marker anywhere, so tree detection honestly
    // falls back to 'static'. Before F-13 that fallback was the ONLY thing the
    // wizard saw, and it reported «Static site» for a background process.
    write(
      'frostdeploy.json',
      JSON.stringify({
        runtime: 'node',
        role: 'worker',
        nodeVersion: '22',
        build: { command: 'npm ci', install: 'npm' },
        run: { command: 'node src/worker.js' },
      }),
    );
    write('package.json', JSON.stringify({ name: 'fd-test-worker', dependencies: {} }));

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.runtime).toBe('node');
    expect(result.role).toBe('worker');
    expect(result.sources.runtime).toBe('frostdeploy.json');
    expect(result.sources.role).toBe('frostdeploy.json');
    expect(result.startCmd).toBe('node src/worker.js');
    expect(result.buildCmd).toBe('npm ci');
    // The framework itself is still an honest non-finding — only runtime/role
    // are known here, and they came from the file.
    expect(result.framework).toBe('static');
    expect(result.sources.framework).toBe('fallback');
    expect(result.nothingDetected).toBe(false);
  });

  it('file-declared runtime:python + role:worker reach the result', async () => {
    write(
      'frostdeploy.json',
      JSON.stringify({
        runtime: 'python',
        role: 'worker',
        build: { install: 'pip' },
        run: { command: '.venv/bin/python bot.py' },
      }),
    );

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.runtime).toBe('python');
    expect(result.role).toBe('worker');
    expect(result.sources.runtime).toBe('frostdeploy.json');
    expect(result.sources.role).toBe('frostdeploy.json');
    expect(result.startCmd).toBe('.venv/bin/python bot.py');
  });

  it('file-declared kind (no runtime) decides the runtime — same derivation as resolveDeployConfig', async () => {
    write('frostdeploy.json', JSON.stringify({ kind: 'node', run: { command: 'node server.js' } }));

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.runtime).toBe('node');
    expect(result.sources.runtime).toBe('frostdeploy.json');
    expect(result.role).toBe('web');
  });

  it('kind:static → runtime static, role web', async () => {
    write('frostdeploy.json', JSON.stringify({ kind: 'static' }));

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.runtime).toBe('static');
    expect(result.role).toBe('web');
    expect(result.sources.runtime).toBe('frostdeploy.json');
  });

  it('a detected SSR framework is a node web service; a static one is a static web service', async () => {
    write('package.json', ASTRO_PKG);
    write('astro.config.mjs', `export default defineConfig({ output: 'server' });`);

    const ssr = await detectFrameworkWithConfig(fsRepoReader(dir));
    expect(ssr.runtime).toBe('node');
    expect(ssr.role).toBe('web');
    expect(ssr.sources.runtime).toBe('detected');

    write('astro.config.mjs', `export default defineConfig({ output: 'static' });`);
    const staticSite = await detectFrameworkWithConfig(fsRepoReader(dir));
    expect(staticSite.runtime).toBe('static');
    expect(staticSite.role).toBe('web');
    expect(staticSite.sources.runtime).toBe('detected');
  });

  it('empty repo — runtime/role are an admitted fallback, never a finding', async () => {
    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.runtime).toBe('static');
    expect(result.role).toBe('web');
    expect(result.sources.runtime).toBe('fallback');
    expect(result.sources.role).toBe('fallback');
  });

  it('a python repo with no frostdeploy.json is detected as python, role from its deps (worker)', async () => {
    // Same gap as the node worker: the single-service /detect endpoint knew
    // only node/static, so an aiogram bot came back as a static site with
    // `npm run build`. The role heuristic is `detectPythonService`'s — reused,
    // not duplicated.
    write('requirements.txt', AIOGRAM_REQUIREMENTS);
    write('bot.py', 'print(1)\n');

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.runtime).toBe('python');
    expect(result.role).toBe('worker');
    expect(result.sources.runtime).toBe('detected');
    expect(result.sources.role).toBe('detected');
    expect(result.startCmd).toBe('.venv/bin/python bot.py');
    expect(result.buildCmd).toBeNull();
    // Something WAS found — the "no package.json, maybe a subdirectory" hint
    // must not fire for a repo that is plainly a python app.
    expect(result.nothingDetected).toBe(false);
  });

  it('a python web repo (fastapi) is role web', async () => {
    write('requirements.txt', FASTAPI_REQUIREMENTS);
    write('main.py', 'app = None\n');

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.runtime).toBe('python');
    expect(result.role).toBe('web');
    expect(result.startCmd).toBe('.venv/bin/python main.py');
  });

  it('python detection is scoped to the effective rootDir, like the rest of detection', async () => {
    write('frostdeploy.json', JSON.stringify({ rootDir: 'bot' }));
    write('bot/requirements.txt', AIOGRAM_REQUIREMENTS);
    write('bot/main.py', 'print(1)\n');

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.rootDir).toBe('bot');
    expect(result.runtime).toBe('python');
    expect(result.role).toBe('worker');
  });

  it('the file wins over a python tree: runtime:node in the file beats requirements.txt on disk', async () => {
    write('frostdeploy.json', JSON.stringify({ runtime: 'node', run: { command: 'node i.js' } }));
    write('requirements.txt', AIOGRAM_REQUIREMENTS);

    const result = await detectFrameworkWithConfig(fsRepoReader(dir));

    expect(result.runtime).toBe('node');
    expect(result.sources.runtime).toBe('frostdeploy.json');
  });
});

/**
 * MS-F1, живой прогон 2026-09-03. Догадочный `static` жёстко нёс
 * `buildCmd: 'npm run build'` из таблицы фреймворков — и предлагал его
 * каталогу, где скрипта `build` нет, и даже каталогу без `package.json`.
 * Первый деплой такого проекта падал на `Missing script: "build"`: панель
 * выдавала команду, которую репозиторий не умеет выполнять.
 */
describe('догадка про сборку сверяется с репозиторием (MS-F1)', () => {
  it('нет скрипта build — команды сборки нет', async () => {
    // Ровно фикстура fd-test-multiservice@nofile, на которой это и поймано.
    write('package.json', JSON.stringify({ name: 'fd-test-web', private: true }));
    write('server.js', 'console.log("hi")');

    const [svc] = await detectServicesInDir(fsRepoReader(dir));
    expect(svc!.buildCmd).toBeNull();
    // Каталог результата остаётся: если сборки нет и dist пуст, об этом
    // скажет шаг «Verifying build output» — понятнее, чем отказ npm.
    expect(svc!.outputDir).toBe('dist');
  });

  it('скрипт build есть — команда предлагается', async () => {
    write('package.json', JSON.stringify({ name: 'site', scripts: { build: 'vite build' } }));

    const [svc] = await detectServicesInDir(fsRepoReader(dir));
    expect(svc!.buildCmd).toBe('npm run build');
  });

  it('package.json нет вовсе — npm-команда не предлагается', async () => {
    write('requirements.txt', 'requests==2.32.0\n');

    const [svc] = await detectServicesInDir(fsRepoReader(dir));
    expect(svc!.buildCmd).toBeNull();
  });

  it('узнанный фреймворк по-прежнему приносит свою команду', async () => {
    // Догадка касается ТОЛЬКО ветки fallback: у Astro команда известна из
    // таблицы и от наличия скрипта не зависит.
    write('package.json', ASTRO_PKG);
    write('astro.config.mjs', 'export default {}');

    const [svc] = await detectServicesInDir(fsRepoReader(dir));
    expect(svc!.buildCmd).toBe('npm run build');
    expect(svc!.framework).toBe('astro-static');
  });
});

/**
 * MS-F6 (живой прогон MS-2, 2026-09-05) — вторая половина промаха MS-F1.
 *
 * `scripts.start` детектор читает, но использует только чтобы УГАДАТЬ фреймворк
 * по маркеру. Не угадали — и каталог с `"start": "node server.js"` объявлялся
 * СТАТИЧЕСКИМ САЙТОМ. Мастер предлагал отдавать его файлами из `dist/`, деплой
 * доходил до «Build output dist/ is missing or empty» и падал. Между тем
 * `scripts.start` — самое явное, что node-пакет может сказать о том, как себя
 * запускать: гадать тут не о чем.
 */
describe('объявленный scripts.start — это процесс, а не статика (MS-F6)', () => {
  it('package.json со start и без фреймворка → node, а не static', async () => {
    // Ровно фикстура fd-test-multiservice@nofile ПОСЛЕ добавления строки,
    // которой ей не хватало.
    write(
      'package.json',
      JSON.stringify({ name: 'fd-test-web', private: true, scripts: { start: 'node server.js' } }),
    );
    write('server.js', 'require("http")');

    const [svc] = await detectServicesInDir(fsRepoReader(dir));
    expect(svc!.runtime).toBe('node');
    expect(svc!.startCmd).toBe('npm start');
    // Сборки по-прежнему нет — скрипта `build` в пакете не появилось (MS-F1).
    expect(svc!.buildCmd).toBeNull();
  });

  it('без start остаётся статикой — гадать не о чем в обе стороны', async () => {
    write('package.json', JSON.stringify({ name: 'site', private: true }));

    const [svc] = await detectServicesInDir(fsRepoReader(dir));
    expect(svc!.runtime).toBe('static');
    expect(svc!.startCmd).toBeNull();
  });

  it('узнанный фреймворк главнее: его команда запуска не подменяется', async () => {
    // У Astro-static процесса нет вовсе, и наличие `start` в пакете это не
    // меняет — правка касается ТОЛЬКО ветки fallback.
    write('package.json', JSON.stringify({ ...JSON.parse(ASTRO_PKG), scripts: { start: 'x' } }));
    write('astro.config.mjs', 'export default {}');

    const [svc] = await detectServicesInDir(fsRepoReader(dir));
    expect(svc!.framework).toBe('astro-static');
    expect(svc!.runtime).toBe('static');
  });
});
