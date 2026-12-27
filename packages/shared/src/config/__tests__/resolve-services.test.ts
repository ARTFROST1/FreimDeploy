import { describe, it, expect } from 'vitest';
import {
  resolveServices,
  parseFrostdeployConfig,
  pickPrimaryOf,
  type ServiceRowLike,
  type FrostdeployConfig,
} from '../frostdeploy-config.js';

const cfg = (o: unknown) => parseFrostdeployConfig(JSON.stringify(o));

/** Full ServiceRowLike factory — override only what a test cares about. */
function mkRow(overrides: Partial<ServiceRowLike> = {}): ServiceRowLike {
  return {
    id: 'svc-1',
    name: 'app',
    runtime: 'node',
    role: 'web',
    rootDir: null,
    buildCmd: null,
    install: 'auto',
    outputDir: null,
    startCmd: 'node dist/server.mjs',
    healthcheckPath: '/',
    port: 4301,
    serviceName: 'fd-legacy',
    domain: null,
    memMax: null,
    cpuQuota: null,
    limitNofile: null,
    extraPath: null,
    nodeVersion: null,
    pythonVersion: null,
    assets: null,
    ...overrides,
  };
}

const PROJECT = {
  name: 'legacy',
  defaults: {
    kind: 'node' as const,
    buildCmd: null,
    startCmd: 'node dist/server.mjs',
    outputDir: null,
    rootDir: null,
  },
};

// Verbatim from spec §5.2 (FNO-shaped: a node web service + a python worker bot).
const FNO_EXAMPLE_CONFIG = {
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

describe('resolveServices — legacy mode (no file.services)', () => {
  it('legacy, no file: single service built from the db row, action keep, no teardown', () => {
    const row = mkRow({
      id: 'row-app',
      name: 'app',
      serviceName: 'fd-legacy',
      port: 4301,
      domain: 'legacy.example.com',
    });
    const result = resolveServices(PROJECT, [row], null);

    expect(result.mode).toBe('legacy');
    expect(result.services).toHaveLength(1);
    expect(result.teardown).toEqual([]);

    const svc = result.services[0]!;
    expect(svc.name).toBe('app');
    expect(svc.serviceName).toBe('fd-legacy');
    expect(svc.port).toBe(4301);
    expect(svc.domain).toBe('legacy.example.com');
    expect(svc.dbServiceId).toBe('row-app');
    expect(svc.action).toBe('keep');
    expect(svc.runtime).toBe('node');
    expect(svc.startCommand).toBe('node dist/server.mjs');
  });

  it('DB-driven multi (review I-1): silent file + >1 db row keeps ALL rows, tears down NONE', () => {
    // The wizard/FNO flow: several services created in the DB, repo has no
    // frostdeploy.json. The file is silent about the topology, so the DB rows
    // are authoritative — every row deploys and nothing is torn down. (Before
    // the I-1 fix this collapsed to legacy mode and deleted `bot`.)
    const app = mkRow({ id: 'row-app', name: 'app', serviceName: 'fd-legacy' });
    const bot = mkRow({
      id: 'row-bot',
      name: 'bot',
      serviceName: 'fd-legacy-bot',
      runtime: 'python',
      role: 'worker',
      port: null,
      startCmd: 'python bot.py',
    });
    const result = resolveServices(PROJECT, [app, bot], null);

    expect(result.mode).toBe('multi');
    expect(result.services).toHaveLength(2);
    // Primary (first row) keeps its identity; non-primary resolves from its own row.
    expect(result.services[0]!.dbServiceId).toBe('row-app');
    expect(result.services[0]!.action).toBe('keep');
    const botSvc = result.services.find((s) => s.name === 'bot')!;
    expect(botSvc.dbServiceId).toBe('row-bot');
    expect(botSvc.action).toBe('keep');
    expect(botSvc.role).toBe('worker');
    expect(botSvc.serviceName).toBe('fd-legacy-bot'); // preserved, never regenerated
    expect(botSvc.startCommand).toBe('python bot.py');
    expect(botSvc.port).toBeNull();
    expect(result.teardown).toEqual([]);
  });

  it('DB-driven multi: a top-level-only silent file applies its fields ONLY to the primary row', () => {
    const app = mkRow({ id: 'row-app', name: 'app', serviceName: 'fd-legacy', buildCmd: 'old' });
    const bot = mkRow({
      id: 'row-bot',
      name: 'bot',
      serviceName: 'fd-legacy-bot',
      role: 'worker',
      port: null,
      startCmd: 'node bot.js',
      buildCmd: 'bot build',
    });
    const file = cfg({ build: { command: 'npm run build:new' } });
    const result = resolveServices(PROJECT, [app, bot], file);

    expect(result.mode).toBe('multi');
    // Primary picks up the top-level file build command...
    expect(result.services[0]!.buildCommand).toBe('npm run build:new');
    // ...the non-primary ignores it and keeps its own db build command.
    expect(result.services.find((s) => s.name === 'bot')!.buildCommand).toBe('bot build');
    expect(result.teardown).toEqual([]);
  });

  it('legacy with file: top-level file fields override db defaults, but identity fields (name/serviceName/port/domain/limits) still come from the db row', () => {
    const row = mkRow({
      id: 'row-app',
      name: 'app',
      serviceName: 'fd-legacy',
      port: 4301,
      domain: 'legacy.example.com',
      memMax: '512M',
      buildCmd: 'old build',
    });
    const file = cfg({
      build: { command: 'npm run build:new' },
      run: { command: 'node dist/new-entry.mjs' },
    });
    const result = resolveServices(PROJECT, [row], file);

    const svc = result.services[0]!;
    expect(svc.buildCommand).toBe('npm run build:new');
    expect(svc.startCommand).toBe('node dist/new-entry.mjs');
    // identity/limits fields are NOT touched by the top-level file fields
    expect(svc.name).toBe('app');
    expect(svc.serviceName).toBe('fd-legacy');
    expect(svc.port).toBe(4301);
    expect(svc.domain).toBe('legacy.example.com');
    expect(svc.memMax).toBe('512M');
  });
});

describe('resolveServices — multi mode (file.services present)', () => {
  it('creates two brand-new services (FNO-shaped: node web + python worker)', () => {
    const file = cfg(FNO_EXAMPLE_CONFIG);
    const result = resolveServices(PROJECT, [], file);

    expect(result.mode).toBe('multi');
    expect(result.services).toHaveLength(2);
    expect(result.teardown).toEqual([]);

    const web = result.services[0]!;
    const bot = result.services[1]!;
    expect(web.name).toBe('web');
    expect(web.serviceName).toBe('fd-legacy-web');
    expect(web.action).toBe('create');
    expect(web.dbServiceId).toBeNull();
    expect(web.runtime).toBe('node');
    expect(web.startCommand).toBe('node dist/server/entry.mjs');
    expect(web.domain).toBeNull();
    expect(web.memMax).toBe('1G');
    expect(web.cpuQuota).toBe('150%');
    expect(web.port).toBeNull();

    expect(bot.name).toBe('bot');
    expect(bot.serviceName).toBe('fd-legacy-bot');
    expect(bot.action).toBe('create');
    expect(bot.runtime).toBe('python');
    expect(bot.role).toBe('worker');
    expect(bot.startCommand).toBe('.venv/bin/python bot.py');
    expect(bot.domain).toBeNull();
    expect(bot.memMax).toBe('256M');
    expect(bot.port).toBeNull(); // worker without a port
  });

  it('keeps an existing service, file build command overrides the db row', () => {
    const dbRow = mkRow({
      id: 'row-web',
      name: 'web',
      serviceName: 'fd-legacy-web',
      buildCmd: 'npm run build:old',
      outputDir: 'old-dist',
      port: 4302,
      domain: 'old.example.com',
      memMax: '256M',
    });
    const file = cfg({
      services: [
        {
          name: 'web',
          runtime: 'node',
          role: 'web',
          build: { command: 'npm run build:new' },
          run: { command: 'node dist/server.mjs' },
        },
      ],
    });
    const result = resolveServices(PROJECT, [dbRow], file);

    expect(result.mode).toBe('multi');
    const svc = result.services[0]!;
    expect(svc.action).toBe('keep');
    expect(svc.dbServiceId).toBe('row-web');
    expect(svc.serviceName).toBe('fd-legacy-web'); // preserved from db, not regenerated
    expect(svc.buildCommand).toBe('npm run build:new'); // file wins
    expect(svc.outputDir).toBe('old-dist'); // db row fills in what the file didn't set
    expect(svc.port).toBe(4302);
    expect(svc.domain).toBe('old.example.com');
    expect(svc.memMax).toBe('256M');
  });

  it('marks db rows absent from the file as teardown', () => {
    const web = mkRow({ id: 'row-web', name: 'web', serviceName: 'fd-legacy-web' });
    const stale = mkRow({
      id: 'row-stale',
      name: 'stale-worker',
      serviceName: 'fd-legacy-stale-worker',
      runtime: 'python',
      role: 'worker',
    });
    const file = cfg({
      services: [
        { name: 'web', runtime: 'node', role: 'web', run: { command: 'node dist/server.mjs' } },
      ],
    });
    const result = resolveServices(PROJECT, [web, stale], file);

    expect(result.teardown).toEqual([stale]);
    expect(result.services).toHaveLength(1);
  });

  /**
   * §9.7: репозиторий с `services[]`, проект создан МИМО мастера (скриптом,
   * импортом, чужим клиентом) — строка называется историческим `app`, а файл
   * зовёт свой primary иначе. Раньше это давало ДВОЙНИКА: новая строка `web`
   * плюс `app` в teardown, а teardown отложен до УСПЕХА деплоя — первый же
   * упавший деплой оставлял лишнюю строку навсегда. Вместе с ней уезжали её
   * порт, её собственные env-переменные (снос строки — каскад по serviceId) и
   * живой юнит `fd-<проект>`, который пересоздавался под новым именем.
   */
  describe('усыновление собственной строки проекта (§9.7)', () => {
    const appRow = () =>
      mkRow({ id: 'row-app', name: 'app', serviceName: 'fd-legacy', port: 4301 });
    const fileWithWeb = () =>
      cfg({
        services: [
          { name: 'web', runtime: 'node', role: 'web', run: { command: 'node dist/server.mjs' } },
          {
            name: 'bot',
            runtime: 'python',
            role: 'worker',
            run: { command: '.venv/bin/python b.py' },
          },
        ],
      });

    it('primary-запись файла усыновляет строку `app` вместо пары «создать + снести»', () => {
      const result = resolveServices(PROJECT, [appRow()], fileWithWeb());

      const web = result.services[0]!;
      expect(web.name).toBe('web');
      expect(web.action).toBe('keep');
      expect(web.dbServiceId).toBe('row-app');
      // Юнит НЕ переименовывается: у собственного сервиса проекта он остаётся
      // `fd-<проект>` без суффикса (D-P2-3), а порт и env-переменные строки
      // переживают миграцию legacy→multi.
      expect(web.serviceName).toBe('fd-legacy');
      expect(web.port).toBe(4301);
      expect(result.teardown).toEqual([]);
    });

    it('усыновление идемпотентно: повторный резолв даёт тот же результат', () => {
      const rows = [appRow()];
      const first = resolveServices(PROJECT, rows, fileWithWeb());
      const second = resolveServices(PROJECT, rows, fileWithWeb());
      expect(second.services[0]!.dbServiceId).toBe(first.services[0]!.dbServiceId);
      expect(second.teardown).toEqual([]);
    });

    it('не усыновляет, когда файл сам объявляет сервис с этим именем', () => {
      const file = cfg({
        services: [
          { name: 'web', runtime: 'node', role: 'web', run: { command: 'node dist/server.mjs' } },
          { name: 'app', runtime: 'node', role: 'web', run: { command: 'node dist/app.mjs' } },
        ],
      });
      const result = resolveServices(PROJECT, [appRow()], file);

      expect(result.services[0]!.dbServiceId).toBeNull(); // web — новая строка
      expect(result.services[0]!.serviceName).toBe('fd-legacy-web');
      expect(result.services[1]!.dbServiceId).toBe('row-app'); // app сошёлся по имени
      expect(result.teardown).toEqual([]);
    });

    it('не усыновляет, когда primary файла УЖЕ есть в БД под своим именем', () => {
      const web = mkRow({ id: 'row-web', name: 'web', serviceName: 'fd-legacy-web' });
      const stale = appRow();
      const result = resolveServices(PROJECT, [web, stale], fileWithWeb());

      expect(result.services[0]!.dbServiceId).toBe('row-web');
      // Осиротевшая строка `app` — настоящий мусор, её и сносим.
      expect(result.teardown).toEqual([stale]);
    });

    it('усыновляется только СОБСТВЕННАЯ строка проекта (serviceName без суффикса)', () => {
      const suffixed = mkRow({ id: 'row-old', name: 'old', serviceName: 'fd-legacy-old' });
      const result = resolveServices(PROJECT, [suffixed], fileWithWeb());

      expect(result.services[0]!.dbServiceId).toBeNull();
      expect(result.services[0]!.serviceName).toBe('fd-legacy-web');
      expect(result.teardown).toEqual([suffixed]);
    });
  });

  it("special case: entry named 'app' with an existing legacy-shaped db row keeps the legacy serviceName (no -app suffix)", () => {
    const appRow = mkRow({ id: 'row-app', name: 'app', serviceName: 'fd-legacy' });
    const file = cfg({
      services: [
        { name: 'app', runtime: 'node', role: 'web', run: { command: 'node dist/server.mjs' } },
      ],
    });
    const result = resolveServices(PROJECT, [appRow], file);

    expect(result.services[0]!.serviceName).toBe('fd-legacy');
    expect(result.services[0]!.action).toBe('keep');
  });

  it('worker service has no port even when its db row is new', () => {
    const file = cfg({
      services: [
        {
          name: 'bot',
          runtime: 'python',
          role: 'worker',
          run: { command: '.venv/bin/python bot.py' },
        },
      ],
    });
    const result = resolveServices(PROJECT, [], file);
    expect(result.services[0]!.port).toBeNull();
    expect(result.services[0]!.role).toBe('worker');
  });

  it('throws with the service name in the message when a web/process service has no start command', () => {
    // Built directly rather than through parseFrostdeployConfig/cfg(): the
    // schema already rejects a missing run.command for a non-static entry at
    // parse time, so this exercises resolveServices' own defensive check for
    // a hand-built FrostdeployConfig (its static type doesn't require
    // run.command — only the zod refinement does).
    const file: FrostdeployConfig = {
      services: [{ name: 'orphan-web', runtime: 'node', role: 'web' }],
    };
    expect(() => resolveServices(PROJECT, [], file)).toThrow(/orphan-web/);
  });

  it('narrows an unrecognized db install value to auto instead of throwing', () => {
    const dbRow = mkRow({
      id: 'row-web',
      name: 'web',
      serviceName: 'fd-legacy-web',
      install: 'some-legacy-value',
    });
    const file = cfg({
      services: [
        { name: 'web', runtime: 'node', role: 'web', run: { command: 'node dist/server.mjs' } },
      ],
    });
    const result = resolveServices(PROJECT, [dbRow], file);
    expect(result.services[0]!.install).toBe('auto');
  });

  it('role falls back to db row before default when file entry omits role', () => {
    const dbRow = mkRow({
      id: 'row-bot',
      name: 'bot',
      serviceName: 'fd-legacy-bot',
      runtime: 'python',
      role: 'worker',
      startCmd: '.venv/bin/python bot.py',
      port: null,
    });
    const file = cfg({
      services: [
        {
          name: 'bot',
          runtime: 'python',
          build: { install: 'auto' },
          run: { command: '.venv/bin/python bot.py' },
        },
      ],
    });
    const result = resolveServices(PROJECT, [dbRow], file);

    const bot = result.services[0]!;
    expect(bot.role).toBe('worker');
  });

  it('file role wins over db row role (file > db > default precedence)', () => {
    const dbRow = mkRow({
      id: 'row-web',
      name: 'web',
      serviceName: 'fd-legacy-web',
      runtime: 'node',
      role: 'worker',
      startCmd: 'node dist/server.mjs',
    });
    const file = cfg({
      services: [
        {
          name: 'web',
          runtime: 'node',
          role: 'web',
          run: { command: 'node dist/server.mjs' },
        },
      ],
    });
    const result = resolveServices(PROJECT, [dbRow], file);

    const web = result.services[0]!;
    expect(web.role).toBe('web');
  });
});

/**
 * Кто получает платформенный адрес — решает ПОРЯДОК В ФАЙЛЕ.
 *
 * `frostdeploy.json` обещает: «первый `web`/`static` в `services[]` становится
 * primary и получает домены проекта». До 2026-09-01 обещание держалось только
 * пока порядок в файле совпадал с порядком появления строк в БД: сервис, чья
 * строка родилась позже соседей (коллизия имён при создании проекта), primary
 * не становился, как бы высоко он ни стоял в файле. На InstaSlider из-за этого
 * платформенный адрес отдавал JSON бэкенда вместо страниц сайта — при зелёном
 * деплое и пройденных healthcheck'ах.
 */
describe('primary — порядок файла, а не времени создания строк', () => {
  const web = (n: string) => ({
    name: n,
    runtime: 'node' as const,
    role: 'web' as const,
    run: { command: 'node dist/server.mjs' },
  });
  const worker = (n: string) => ({
    name: n,
    runtime: 'python' as const,
    role: 'worker' as const,
    run: { command: '.venv/bin/python bot.py' },
  });

  it('файл [web, api, worker] + строки БД в обратном порядке → primary = web', () => {
    // Ровно живой случай: строка `api` старше, `web` создалась последней,
    // поэтому в порядке БД (аргумент функции) она идёт после api.
    const rows = [
      mkRow({ id: 'row-api', name: 'api', serviceName: 'fd-legacy-api', port: 4302 }),
      mkRow({ id: 'row-web', name: 'web', serviceName: 'fd-legacy-web', port: 4303 }),
      mkRow({
        id: 'row-worker',
        name: 'worker',
        serviceName: 'fd-legacy-worker',
        runtime: 'python',
        role: 'worker',
        port: null,
        startCmd: '.venv/bin/python bot.py',
      }),
    ];
    const file = cfg({ services: [web('web'), web('api'), worker('worker')] });
    const result = resolveServices(PROJECT, rows, file);

    expect(result.services.map((s) => s.name)).toEqual(['web', 'api', 'worker']);
    expect(pickPrimaryOf(result.services)!.name).toBe('web');
    expect(pickPrimaryOf(result.services)!.port).toBe(4303);
  });

  it('файл [worker, web] → primary = web (воркер главным быть не может)', () => {
    const file = cfg({ services: [worker('bot'), web('web')] });
    const result = resolveServices(PROJECT, [], file);

    expect(result.services.map((s) => s.name)).toEqual(['bot', 'web']);
    expect(pickPrimaryOf(result.services)!.name).toBe('web');
  });

  it('файл только из воркеров → primary = первый сервис файла (фолбэк сохранён)', () => {
    const file = cfg({ services: [worker('bot'), worker('queue')] });
    const result = resolveServices(PROJECT, [], file);

    // Маршрутизировать некого, но зеркало projects.kind/port обязано на
    // кого-то указывать — иначе шапка проекта в панели пуста.
    expect(pickPrimaryOf(result.services)!.name).toBe('bot');
  });

  it('legacy-проект без services[] → primary = первая строка БД (поведение не изменилось)', () => {
    const app = mkRow({ id: 'row-app', name: 'app', serviceName: 'fd-legacy' });
    const result = resolveServices(PROJECT, [app], null);

    expect(result.mode).toBe('legacy');
    expect(pickPrimaryOf(result.services)!.name).toBe('app');
    expect(pickPrimaryOf(result.services)!.dbServiceId).toBe('row-app');
  });

  it('DB-ведомый мультисервис (файл молчит) → primary = первая строка в порядке БД', () => {
    // Здесь файл о топологии не говорит ничего, поэтому авторитет у БД —
    // и «первый» означает первый в порядке разрешения строк, который вызывающий
    // (пайплайн) читает через serviceResolveOrder.
    const app = mkRow({ id: 'row-app', name: 'app', serviceName: 'fd-legacy' });
    const bot = mkRow({
      id: 'row-bot',
      name: 'bot',
      serviceName: 'fd-legacy-bot',
      runtime: 'python',
      role: 'worker',
      port: null,
      startCmd: '.venv/bin/python bot.py',
    });
    const result = resolveServices(PROJECT, [app, bot], null);

    expect(result.mode).toBe('multi');
    expect(pickPrimaryOf(result.services)!.name).toBe('app');
  });

  it('пустой список — undefined, а не бросок', () => {
    expect(pickPrimaryOf([])).toBeUndefined();
  });
});

describe('resolveServices — assets', () => {
  const ASSETS = {
    root: 'dist/client',
    paths: ['/_astro/*'],
    cacheControl: 'public, max-age=31536000, immutable',
    fallback: 'proxy' as const,
  };

  it('resolves a file-declared block, filling in the defaults', () => {
    const file = cfg({
      services: [
        {
          name: 'web',
          runtime: 'node',
          run: { command: 'node dist/server/entry.mjs' },
          assets: { root: 'dist/client', paths: ['/_astro/*'] },
        },
      ],
    });
    expect(resolveServices(PROJECT, [], file).services[0]!.assets).toEqual(ASSETS);
  });

  it('keeps the db row block when the file entry declares none', () => {
    const dbRow = mkRow({ name: 'web', assets: ASSETS });
    const file = cfg({
      services: [{ name: 'web', runtime: 'node', run: { command: 'node dist/server.mjs' } }],
    });
    expect(resolveServices(PROJECT, [dbRow], file).services[0]!.assets).toEqual(ASSETS);
  });

  it('the file wins over the db row', () => {
    const dbRow = mkRow({ name: 'web', assets: ASSETS });
    const file = cfg({
      services: [
        {
          name: 'web',
          runtime: 'node',
          run: { command: 'node dist/server.mjs' },
          assets: {
            root: 'build/static',
            paths: ['/assets/*'],
            cacheControl: 'public, max-age=60',
          },
        },
      ],
    });
    expect(resolveServices(PROJECT, [dbRow], file).services[0]!.assets).toEqual({
      root: 'build/static',
      paths: ['/assets/*'],
      cacheControl: 'public, max-age=60',
      fallback: 'proxy',
    });
  });

  // A service converted node → static must not keep serving a stale docroot:
  // its whole outputDir is served off disk now, and the block means nothing.
  it('drops a stale db block when the entry turns static', () => {
    const dbRow = mkRow({ name: 'web', runtime: 'node', assets: ASSETS });
    const file = cfg({
      services: [{ name: 'web', runtime: 'static', build: { output: 'dist' } }],
    });
    expect(resolveServices(PROJECT, [dbRow], file).services[0]!.assets).toBeNull();
  });

  // DB-driven multi (wizard flow, no frostdeploy.json): the non-primary rows
  // resolve from their own row, assets included.
  it('carries a non-primary db row block through the DB-driven multi path', () => {
    const rows = [
      mkRow({ id: 'a', name: 'app', serviceName: 'fd-legacy' }),
      mkRow({ id: 'b', name: 'api', serviceName: 'fd-legacy-api', port: 4302, assets: ASSETS }),
    ];
    const result = resolveServices(PROJECT, rows, null);
    expect(result.mode).toBe('multi');
    expect(result.services[1]!.assets).toEqual(ASSETS);
  });
});

// Команда миграции приходит ТОЛЬКО из frostdeploy.json: колонки в БД под неё
// нет и не заводится (дизайн-спека §3.1, инвариант 19 карты пайплайна).
describe('resolveServices — migrateCommand', () => {
  it('file-driven multi: an entry that declares migrate carries it through', () => {
    const file = cfg({
      services: [
        {
          name: 'api',
          runtime: 'node',
          run: { command: 'node dist/index.js', migrate: 'node dist/migrate.js' },
        },
      ],
    });
    expect(resolveServices(PROJECT, [], file).services[0]!.migrateCommand).toBe(
      'node dist/migrate.js',
    );
  });

  it('file-driven multi: an entry without migrate resolves to null', () => {
    const file = cfg({
      services: [{ name: 'api', runtime: 'node', run: { command: 'node dist/index.js' } }],
    });
    expect(resolveServices(PROJECT, [], file).services[0]!.migrateCommand).toBeNull();
  });

  it('file-driven multi: only the declaring service gets a command', () => {
    const file = cfg({
      services: [
        { name: 'web', runtime: 'node', run: { command: 'node dist/server.mjs' } },
        {
          name: 'api',
          runtime: 'node',
          run: { command: 'node dist/index.js', migrate: 'node dist/migrate.js' },
        },
      ],
    });
    const { services } = resolveServices(PROJECT, [], file);
    expect(services.map((s) => s.migrateCommand)).toEqual([null, 'node dist/migrate.js']);
  });

  // Строка БД источником быть не может — под команду миграции колонки нет.
  it('file-driven multi: a matching db row cannot supply a command the file omitted', () => {
    const dbRow = mkRow({ name: 'api', serviceName: 'fd-legacy-api' });
    const file = cfg({
      services: [{ name: 'api', runtime: 'node', run: { command: 'node dist/index.js' } }],
    });
    expect(resolveServices(PROJECT, [dbRow], file).services[0]!.migrateCommand).toBeNull();
  });

  it('DB-driven multi: a kept db row with no file resolves to null', () => {
    const rows = [
      mkRow({ id: 'a', name: 'app', serviceName: 'fd-legacy' }),
      mkRow({ id: 'b', name: 'api', serviceName: 'fd-legacy-api', port: 4302 }),
    ];
    const result = resolveServices(PROJECT, rows, null);
    expect(result.mode).toBe('multi');
    expect(result.services.map((s) => s.migrateCommand)).toEqual([null, null]);
  });

  it('legacy: a top-level run.migrate reaches the single resolved service', () => {
    const file = cfg({
      kind: 'node',
      run: { command: 'node dist/server.mjs', migrate: 'npm run db:migrate' },
    });
    const result = resolveServices(PROJECT, [mkRow()], file);
    expect(result.mode).toBe('legacy');
    expect(result.services[0]!.migrateCommand).toBe('npm run db:migrate');
  });

  it('legacy: no file at all → null', () => {
    const result = resolveServices(PROJECT, [mkRow()], null);
    expect(result.mode).toBe('legacy');
    expect(result.services[0]!.migrateCommand).toBeNull();
  });
});

/**
 * Спека мультисервиса R4: длина и коллизии `serviceName`. Проверки в коде
 * (`assertValidServiceName`) стояли с самого начала, а теста на них не было ни
 * одного — то есть держались на честном слове. Имя уезжает в имя systemd-юнита
 * на ЧУЖОМ сервере: и слишком длинное, и с недопустимым символом ломается уже
 * там, посреди деплоя.
 */
describe('serviceName — длина и коллизии (спека R4)', () => {
  const projectOf = (name: string) => ({ ...PROJECT, name });

  it('пропускает предельные 100 символов: fd- + 64 (проект) + - + 32 (сервис)', () => {
    const project = projectOf('p'.repeat(64));
    const service = 's'.repeat(32);
    const file = cfg({
      services: [{ name: service, runtime: 'node', run: { command: 'node x.js' } }],
    });
    const resolved = resolveServices(project, [], file).services[0]!;
    expect(resolved.serviceName).toHaveLength(100);
  });

  // Схемы имён (проект ≤64, сервис ≤32) держат потолок сами, но `resolveServices`
  // зовут и мимо них — со строками БД и с вручную собранным конфигом.
  it('бросает, когда выведенное имя длиннее потолка', () => {
    const project = projectOf('p'.repeat(70));
    const file = cfg({
      services: [{ name: 's'.repeat(32), runtime: 'node', run: { command: 'node x.js' } }],
    });
    expect(() => resolveServices(project, [], file)).toThrow(/serviceName.*invalid|≤100/);
  });

  it('бросает на строке БД с испорченным serviceName (правленая руками БД)', () => {
    const rows = [
      mkRow({ id: 'a', name: 'app', serviceName: 'fd-legacy' }),
      mkRow({ id: 'b', name: 'api', serviceName: 'Fd-Legacy Api!', port: 4302 }),
    ];
    expect(() => resolveServices(PROJECT, rows, null)).toThrow(/serviceName/);
  });

  // Коллизия РАЗНЫХ проектов на одно имя юнита: `a-b` + `c` и `a` + `b-c` дают
  // один и тот же `fd-a-b-c`. Функция вывода имени этого не видит и видеть не
  // может — единственная линия обороны стоит в БД (уникальный индекс
  // `uq_services_server_service` по паре server+serviceName). Тест фиксирует,
  // что коллизия действительно достижима, чтобы индекс никто не «упростил».
  it('вывод имени допускает коллизию двух проектов — ловит её только БД', () => {
    const file = (svc: string) =>
      cfg({ services: [{ name: svc, runtime: 'node', run: { command: 'node x.js' } }] });
    const first = resolveServices(projectOf('a-b'), [], file('c')).services[0]!;
    const second = resolveServices(projectOf('a'), [], file('b-c')).services[0]!;
    expect(first.serviceName).toBe(second.serviceName);
    expect(first.serviceName).toBe('fd-a-b-c');
  });

  it('дубликат имени внутри services[] отвергается схемой файла, не резолвом', () => {
    expect(() =>
      cfg({
        services: [
          { name: 'web', runtime: 'node', run: { command: 'node x.js' } },
          { name: 'web', runtime: 'node', run: { command: 'node y.js' } },
        ],
      }),
    ).toThrow(/duplicate service name/);
  });
});
