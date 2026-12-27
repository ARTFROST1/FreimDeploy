/**
 * E2E pipeline test for the MULTI-SERVICE deploy loop (Phase 2, Task 8) with
 * REAL side effects in a tmpdir: real git repo, real rsync, real symlink swap,
 * real per-service env files. Only systemctl/sudo/curl are PATH-stubbed
 * (recorded to a call log) — the same "no untested layer below the mocks"
 * standard as deploy-pipeline.e2e.test.ts.
 *
 * The three brief scenarios:
 *  1. happy multi   — node-web (web/) + node-worker (bot/): two units, one swap,
 *                     web has PORT + shared/env/web.env, worker has no PORT +
 *                     shared/env/bot.env, both healthchecks pass, success.
 *  2. rollback-all  — a service created in THIS deploy fails to restart → the
 *                     symlink rolls back to the previous release, the previous
 *                     service set is restarted, and the newly-created unit/row
 *                     is removed. Deploy failed.
 *  3. teardown      — a redeploy whose file drops a service tears down its unit
 *                     and deletes its row.
 *
 * Design note: both process services use the `node` runtime (a `node -e`-style
 * server.js/bot.js) rather than one python venv — python's per-service unit
 * rendering + real venv install is already covered by the python worker e2e in
 * deploy-pipeline.e2e.test.ts, and node/node keeps this suite fast (no venv).
 */
import { envFrameStubPrelude } from './build-helper-stub.js';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

// Real-fs e2e like deploy-pipeline.e2e.test.ts, whose tests carry explicit
// 30-60s budgets. These ran under vitest's default 5s and passed standalone
// (~1-5s each) but blow it under full-suite parallel load as the suite grows —
// same per-file budget as the sibling harness, set once instead of per-it.
vi.setConfig({ testTimeout: 30_000 });
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
  existsSync,
  chmodSync,
  readlinkSync,
  realpathSync,
  readdirSync,
  statSync,
  lstatSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, projects, deployments, services, deploymentLogs } from '@fd/db';
import type { DbClient } from '@fd/db';
import { handleDeployJob, type PipelineDeps } from '../deploy-pipeline.js';
import { deriveUnixUser } from '../unix-user.js';
import { setSetting } from '../../services/settings-service.js';
import { createProject } from '../../services/project-service.js';
import { createService } from '../../services/service-service.js';
import { enqueueDeploy, claimNextJob, completeJob } from '../../queue/job-queue.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

let base: string;
let stubDir: string;
let callLog: string;
let caddyConfigFile: string;
let originRepo: string;
let savedPath: string;
let savedUnitDir: string | undefined;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeStub(name: string, body: string): void {
  const path = join(stubDir, name);
  writeFileSync(path, `#!/bin/bash\necho "${name} $@" >> "${callLog}"\n${body}\n`);
  chmodSync(path, 0o755);
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'fd-ms-e2e-'));
  stubDir = join(base, 'bin');
  callLog = join(base, 'calls.log');
  caddyConfigFile = join(base, 'caddy-applied.json');
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(callLog, '');

  makeStub('sudo', 'exec "$@"');
  // Stand-in for the root-owned validating helper (scripts/fd-install-unit).
  // The real one hardcodes /etc/systemd/system on purpose, so the suite points
  // FD_UNIT_HELPER at this stub, which honours FD_UNIT_DIR instead.
  makeStub(
    'fd-install-unit',
    'if [ "$1" = "--remove" ]; then rm -f "$FD_UNIT_DIR/$2.service"; exit 0; fi\n' +
      'mkdir -p "$FD_UNIT_DIR"\ncat > "$FD_UNIT_DIR/$1.service"\nexit 0',
  );
  makeStub('fd-create-user', 'exit 0');
  // FD_STUB_FAIL_RESTART=<service> makes `restart <service>` exit non-zero.
  makeStub(
    'systemctl',
    'if [ "$1" = "is-active" ]; then echo active; exit 0; fi\n' +
      'if [ "$1" = "show" ]; then printf "NRestarts=0\\nActiveState=active\\nSubState=running\\n"; exit 0; fi\n' +
      'if [ "$1" = "restart" ] && [ -n "$FD_STUB_FAIL_RESTART" ] && [ "$2" = "$FD_STUB_FAIL_RESTART" ]; then echo "restart failed" >&2; exit 1; fi\n' +
      'exit 0',
  );
  makeStub(
    'curl',
    `# applyCaddyConfig просит у curl код ответа через -w '%{http_code}' и читает его
# со stdout (QA E-6/F-30: прежний -sf выбрасывал тело с ПРИЧИНОЙ отказа).
# Заглушка обязана это эмулировать, иначе code окажется пустым и деплой «упадёт»
# на ровном месте. Флаг ставим ПЕРВЫМ проходом, но stdin читаем ДО того, как
# что-то печатать: конфиг приходит именно туда, и тесты его потом проверяют.
want_code=""
for a in "$@"; do case "$a" in *http_code*) want_code=1 ;; esac; done
cat > ${JSON.stringify(caddyConfigFile)} 2>/dev/null
[ -n "$want_code" ] && printf 200
exit 0`,
  );

  savedPath = process.env.PATH!;
  process.env.PATH = `${stubDir}:${savedPath}`;
  savedUnitDir = process.env.FD_UNIT_DIR;
  process.env.FD_UNIT_DIR = join(base, 'units');
  process.env.FD_UNIT_HELPER = join(stubDir, 'fd-install-unit');
  process.env.FD_SYSTEMCTL_HELPER = 'systemctl';
  process.env.FD_USER_HELPER = join(stubDir, 'fd-create-user');
  mkdirSync(join(base, 'units'), { recursive: true });

  originRepo = join(base, 'origin');
  mkdirSync(originRepo);
  git(originRepo, 'init', '-b', 'main');
  git(originRepo, 'config', 'user.email', 'test@test');
  git(originRepo, 'config', 'user.name', 'test');
});

afterAll(() => {
  process.env.PATH = savedPath;
  if (savedUnitDir === undefined) delete process.env.FD_UNIT_DIR;
  else process.env.FD_UNIT_DIR = savedUnitDir;
  delete process.env.FD_UNIT_HELPER;
  delete process.env.FD_SYSTEMCTL_HELPER;
  delete process.env.FD_USER_HELPER;
  rmSync(base, { recursive: true, force: true });
});

function commitFiles(files: Record<string, string>, message: string): string {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(originRepo, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  git(originRepo, 'add', '-A');
  git(originRepo, 'commit', '-m', message, '--allow-empty');
  return git(originRepo, 'rev-parse', 'HEAD');
}

function createDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

interface TestCtx {
  db: DbClient;
  deps: PipelineDeps;
  events: Array<{
    type: string;
    step?: string;
    status?: string;
    message?: string;
    error?: string;
    service?: string;
  }>;
  projectId: string;
  baseDir: string;
  name: string;
}

/** A project with NO services rows — the pipeline creates them from the file. */
function setup(name: string): TestCtx {
  const db = createDb();
  const events: TestCtx['events'] = [];
  const baseDir = join(base, 'apps', name);

  db.insert(servers)
    .values({ id: 'srv1', name: 'test-server', host: '127.0.0.1', isLocal: true, status: 'online' })
    .onConflictDoNothing()
    .run();
  db.insert(projects)
    .values({
      id: `p-${name}`,
      name,
      serverId: 'srv1',
      repoUrl: 'https://github.com/test/repo',
      kind: 'node',
      baseDir,
      serviceName: `fd-${name}`,
      runUser: null,
    })
    .run();

  mkdirSync(baseDir, { recursive: true });
  execFileSync('git', ['clone', originRepo, join(baseDir, 'src')], { encoding: 'utf8' });

  const deps: PipelineDeps = {
    db,
    resolvePrivateKey: async () => {
      throw new Error('not used for local');
    },
    getEnvVars: () => [{ key: 'SECRET_TOKEN', value: 'v"al\\ue' }],
    getRepoCredentials: async () => undefined,
    onEvent: (_pid, e) => events.push(e as never),
  };

  return { db, deps, events, projectId: `p-${name}`, baseDir, name };
}

/**
 * A project created through the REAL production entry point (createProject),
 * not a raw db.insert — it seeds a default 'app' services row at creation
 * time (see project-service.ts), so `dbServices[0]` is already populated the
 * very first time this project's deploy job runs `resolveServices`. Every
 * other fixture in this suite starts from zero services rows (`setup()`
 * above), which only ever exercises resolveServices' 'create' branch; this
 * one exercises 'keep' on a project's actual first deploy.
 */
function setupViaCreateProject(
  name: string,
  opts: { startCmd?: string; buildCmd?: string } = {},
): TestCtx {
  const db = createDb();
  const events: TestCtx['events'] = [];

  db.insert(servers)
    .values({ id: 'srv1', name: 'test-server', host: '127.0.0.1', isLocal: true, status: 'online' })
    .onConflictDoNothing()
    .run();

  const savedFdBaseDir = process.env.FD_BASE_DIR;
  process.env.FD_BASE_DIR = join(base, 'apps');
  let created: ReturnType<typeof createProject>;
  try {
    created = createProject(db, {
      name,
      serverId: 'srv1',
      repoUrl: 'https://github.com/test/repo',
      kind: 'node',
      ...(opts.startCmd ? { startCmd: opts.startCmd } : {}),
      ...(opts.buildCmd ? { buildCmd: opts.buildCmd } : {}),
      runUser: null,
    } as unknown as Parameters<typeof createProject>[1]);
  } finally {
    if (savedFdBaseDir === undefined) delete process.env.FD_BASE_DIR;
    else process.env.FD_BASE_DIR = savedFdBaseDir;
  }

  const baseDir = created.baseDir;
  mkdirSync(baseDir, { recursive: true });
  execFileSync('git', ['clone', originRepo, join(baseDir, 'src')], { encoding: 'utf8' });

  const deps: PipelineDeps = {
    db,
    resolvePrivateKey: async () => {
      throw new Error('not used for local');
    },
    getEnvVars: () => [{ key: 'SECRET_TOKEN', value: 'v"al\\ue' }],
    getRepoCredentials: async () => undefined,
    onEvent: (_pid, e) => events.push(e as never),
  };

  return { db, deps, events, projectId: created.id, baseDir, name };
}

async function deploy(ctx: TestCtx, sha: string, force = false) {
  const { deploymentId } = enqueueDeploy(ctx.db, {
    projectId: ctx.projectId,
    serverId: 'srv1',
    sha,
    commitMsg: null,
    triggeredBy: 'manual',
    force,
  });
  const job = claimNextJob(ctx.db)!;
  expect(job).toBeTruthy();
  try {
    await handleDeployJob(ctx.deps, job);
    completeJob(ctx.db, job.id);
  } catch (err) {
    completeJob(ctx.db, job.id, err instanceof Error ? err.message : String(err));
    throw err;
  }
  return deploymentId;
}

const WEB_SERVER = 'console.log("web up")';
const BOT_SCRIPT = 'console.log("bot up")';

function multiConfig(withBot: boolean): string {
  const svcs: unknown[] = [
    {
      name: 'web',
      runtime: 'node',
      role: 'web',
      rootDir: 'web',
      build: { command: null, install: 'none' },
      run: { command: 'node server.js', healthcheckPath: '/health' },
    },
  ];
  if (withBot) {
    svcs.push({
      name: 'bot',
      runtime: 'node',
      role: 'worker',
      rootDir: 'bot',
      build: { command: null, install: 'none' },
      run: { command: 'node bot.js' },
    });
  }
  return JSON.stringify({ services: svcs });
}

function svcRows(ctx: TestCtx) {
  return ctx.db.select().from(services).where(eq(services.projectId, ctx.projectId)).all();
}

/** Legacy single-service frostdeploy.json (no services[]) — root server.js. */
function legacyConfig(): string {
  return JSON.stringify({
    kind: 'node',
    build: { command: null, install: 'none' },
    run: { command: 'node server.js', healthcheckPath: '/health' },
  });
}

/** Multi config whose sole web service has a build command that fails hard. */
function multiConfigFailingBuild(): string {
  return JSON.stringify({
    services: [
      {
        name: 'web',
        runtime: 'node',
        role: 'web',
        rootDir: 'web',
        build: { command: 'exit 1', install: 'none' },
        run: { command: 'node server.js', healthcheckPath: '/health' },
      },
    ],
  });
}

/**
 * Establish a backfilled-style legacy project by running one successful legacy
 * deploy: creates the `app` services row (serviceName fd-<name>, port), the
 * fd-<name>.service unit file, and a `current` release symlink — exactly the
 * state a pre-multiservice project carries after the services backfill.
 */
async function seedLegacy(ctx: TestCtx): Promise<{ appUnit: string; goodCurrent: string }> {
  const sha = commitFiles(
    { 'server.js': WEB_SERVER, 'frostdeploy.json': legacyConfig() },
    `legacy seed ${ctx.name}`,
  );
  await deploy(ctx, sha);
  return {
    appUnit: join(base, 'units', `fd-${ctx.name}.service`),
    goodCurrent: readlinkSync(join(ctx.baseDir, 'current')),
  };
}

/**
 * Конфиг реальной фикстуры `fd-test-multiservice`: `build` объявлен, но
 * `command` в нём НЕТ. Это не то же самое, что `command: null` («сборки нет»),
 * — это «команду не называли», и разрешается она нашим умолчанием
 * `npm run build`. У пакета фикстуры скрипта `build` нет вовсе, поэтому
 * запускать умолчание нельзя (MS-F2).
 */
function configBuildCommandOmitted(): string {
  return JSON.stringify({
    services: [
      {
        name: 'web',
        runtime: 'node',
        role: 'web',
        rootDir: 'web',
        build: { install: 'none' },
        run: { command: 'node server.js', healthcheckPath: '/health' },
      },
    ],
  });
}

/**
 * MS-F11. Деплой писал в строку сервиса РАЗРЕШЁННУЮ команду сборки — то есть
 * и своё собственное умолчание тоже. На следующем разрешении `dbRow.buildCmd`
 * уже не `null`, поэтому `buildCommandIsDefault` становится `false`, и защита
 * MS-F2 («не запускать умолчание, если скрипта `build` в пакете нет»)
 * обходится стороной.
 *
 * Дефект отложенный и потому незаметный: ПЕРВЫЙ деплой проходит правильно,
 * падает ВТОРОЙ — тот, где сборка реально запускается. Поймано на MS-7
 * (2026-09-05): смена ветки у `ms3-file` дала первую за долгое время
 * настоящую сборку, и она упала на `npm error Missing script: "build"` — при
 * том что ни файл, ни строка команды не объявляли.
 */
describe('deploy pipeline E2E (умолчание сборки не отвердевает в строке, MS-F11)', () => {
  it('первый деплой не записывает умолчание в services.buildCmd', async () => {
    const name = `ms-f11-${Date.now()}`;
    const ctx = setup(name);

    const sha = commitFiles(
      { 'web/server.js': WEB_SERVER, 'frostdeploy.json': configBuildCommandOmitted() },
      'build.command omitted',
    );
    const id = await deploy(ctx, sha);
    expect(ctx.db.select().from(deployments).where(eq(deployments.id, id)).get()?.status).toBe(
      'success',
    );

    const web = svcRows(ctx).find((r) => r.name === 'web');
    // `null`, а не `'npm run build'`: строка обязана помнить, что команды НЕ
    // называли. Резолвер выводит из `null` то же самое умолчание — но выводит
    // его КАК умолчание, чем оно и является.
    expect(web!.buildCmd).toBeNull();
  });

  /**
   * Собственно регрессия: второй деплой с ДРУГИМ коммитом, то есть с настоящей
   * сборкой. До правки он падал на `npm error Missing script: "build"`.
   */
  it('второй деплой по-прежнему узнаёт умолчание и не запускает его', async () => {
    const name = `ms-f11b-${Date.now()}`;
    const ctx = setup(name);

    const sha1 = commitFiles(
      { 'web/server.js': WEB_SERVER, 'frostdeploy.json': configBuildCommandOmitted() },
      'first',
    );
    await deploy(ctx, sha1);

    const sha2 = commitFiles(
      {
        'web/server.js': `${WEB_SERVER}
// second
`,
        'frostdeploy.json': configBuildCommandOmitted(),
      },
      'second',
    );
    const id2 = await deploy(ctx, sha2);

    const row = ctx.db.select().from(deployments).where(eq(deployments.id, id2)).get();
    expect(row?.status).toBe('success');
    expect(row?.error ?? '').not.toContain('Missing script');
    expect(svcRows(ctx).find((r) => r.name === 'web')!.buildCmd).toBeNull();
  });
});

describe('deploy pipeline E2E (multi-service)', () => {
  it('deploys node-web + node-worker: two units, one swap, per-service env, both healthy', async () => {
    const name = `ms-${Date.now()}`;
    const ctx = setup(name);
    setSetting(ctx.db, 'platform_domain', 'obrazz-ai.ru');

    const sha = commitFiles(
      {
        'web/server.js': WEB_SERVER,
        'bot/bot.js': BOT_SCRIPT,
        'frostdeploy.json': multiConfig(true),
      },
      'multi web + bot',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      const deploymentId = await deploy(ctx, sha);
      expect(
        ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
      ).toBe('success');
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }

    // One current symlink → one release for the whole project.
    const current = readlinkSync(join(ctx.baseDir, 'current'));
    expect(current).toContain('/releases/');

    // Two units: web has PORT, bot never does.
    const webUnit = join(base, 'units', `fd-${name}-web.service`);
    const botUnit = join(base, 'units', `fd-${name}-bot.service`);
    expect(existsSync(webUnit)).toBe(true);
    expect(existsSync(botUnit)).toBe(true);
    expect(readFileSync(webUnit, 'utf8')).toContain('Environment=PORT=');
    expect(readFileSync(webUnit, 'utf8')).toMatch(/WorkingDirectory=.*\/current\/web/);
    expect(readFileSync(botUnit, 'utf8')).not.toContain('Environment=PORT=');
    expect(readFileSync(botUnit, 'utf8')).toMatch(/WorkingDirectory=.*\/current\/bot/);

    // Per-service env files, 0600, each linked into its service rootDir.
    const webEnv = join(ctx.baseDir, 'shared', 'env', 'web.env');
    const botEnv = join(ctx.baseDir, 'shared', 'env', 'bot.env');
    expect(statSync(webEnv).mode & 0o777).toBe(0o600);
    expect(statSync(botEnv).mode & 0o777).toBe(0o600);
    expect(readFileSync(webEnv, 'utf8')).toContain('SECRET_TOKEN');
    expect(readFileSync(join(current, 'web', '.env'), 'utf8')).toContain('SECRET_TOKEN');
    expect(readFileSync(join(current, 'bot', '.env'), 'utf8')).toContain('SECRET_TOKEN');

    // services rows: web active with a port, bot active with no port.
    const rows = svcRows(ctx);
    const web = rows.find((r) => r.name === 'web');
    const bot = rows.find((r) => r.name === 'bot');
    expect(web?.status).toBe('active');
    expect(web?.port).toBe(4300);
    expect(web?.serviceName).toBe(`fd-${name}-web`);
    expect(bot?.status).toBe('active');
    expect(bot?.port).toBeNull();

    // Mirror to projects for the still-single-service UI (D-P2-5): primary = web.
    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.status).toBe('active');
    expect(proj?.currentSha).toBe(sha);
    expect(proj?.kind).toBe('node');
    expect(proj?.port).toBe(4300);
  });

  // Выдержка воркера (10с по умолчанию) нужна на КАЖДОГО воркера, но не
  // ПОДРЯД: перезапуски всех юнитов уже позади, поэтому одно общее окно даёт
  // каждому полную выдержку. Последовательные паузы стоили ровно N×10 секунд
  // деплоя ни за что — на трёх ботах это полминуты.
  //
  // Проверяется по длительности шага из лога — той самой, которую деплой теперь
  // пишет о себе сам.
  it('выдерживает всех воркеров одним окном, а не по очереди', async () => {
    const name = `settle-${Date.now()}`;
    const ctx = setup(name);

    const sha = commitFiles(
      {
        'bot/bot.js': BOT_SCRIPT,
        'bot2/bot.js': BOT_SCRIPT,
        'frostdeploy.json': JSON.stringify({
          services: [
            {
              name: 'bot',
              runtime: 'node',
              role: 'worker',
              rootDir: 'bot',
              build: { command: null, install: 'none' },
              run: { command: 'node bot.js' },
            },
            {
              name: 'bot2',
              runtime: 'node',
              role: 'worker',
              rootDir: 'bot2',
              build: { command: null, install: 'none' },
              run: { command: 'node bot.js' },
            },
          ],
        }),
      },
      'two workers',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '600';
    let deploymentId: string;
    try {
      deploymentId = await deploy(ctx, sha);
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }

    expect(
      ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
    ).toBe('success');

    const log = ctx.db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.deploymentId, deploymentId))
      .all()
      .map((r) => r.chunk)
      .join('\n');
    const match = /<== Health check: ([\d.]+)s/.exec(log);
    expect(match).toBeTruthy();
    // Две последовательные выдержки — это 1.2с; одно общее окно — 0.6с плюс
    // опрос systemd. Порог посередине, чтобы тест ловил регрессию, а не
    // медленный CI.
    expect(Number(match![1])).toBeLessThan(1.0);
  });

  // The multi branch grants web-server access in its own loop, separate from
  // the legacy branch — a `assets` block on a services[] entry has to reach it.
  it('serves a per-service assets block off disk and opens only that docroot', async () => {
    const name = `ms-assets-${Date.now()}`;
    const ctx = setup(name);
    setSetting(ctx.db, 'platform_domain', 'obrazz-ai.ru');

    const sha = commitFiles(
      {
        'web/server.js': WEB_SERVER,
        'frostdeploy.json': JSON.stringify({
          services: [
            {
              name: 'web',
              runtime: 'node',
              role: 'web',
              rootDir: 'web',
              build: {
                command:
                  'mkdir -p dist/client/_astro dist/server && echo "body{}" > dist/client/_astro/app.css && ' +
                  'echo "export{}" > dist/server/entry.mjs && chmod 600 dist/server/entry.mjs',
                install: 'none',
              },
              run: { command: 'node server.js', healthcheckPath: '/health' },
              assets: {
                root: 'dist/client',
                paths: ['/_astro/*'],
                cacheControl: 'public, max-age=600',
              },
            },
          ],
        }),
      },
      'multi web with assets',
    );

    await deploy(ctx, sha);

    const config = JSON.parse(readFileSync(caddyConfigFile, 'utf8')) as {
      apps: {
        http: {
          servers: {
            main: {
              routes: Array<{
                match?: Array<{ host?: string[] }>;
                handle: Array<{
                  routes?: Array<{
                    match?: Array<{ path?: string[] }>;
                    handle: Array<Record<string, unknown>>;
                  }>;
                }>;
              }>;
            };
          };
        };
      };
    };
    const route = config.apps.http.servers.main.routes.find((r) =>
      r.match?.[0]?.host?.includes(`${name}.obrazz-ai.ru`),
    )!;
    const subroutes = route.handle[0]!.routes!;
    expect(subroutes).toHaveLength(3);
    // rootDir-aware и здесь: матчер `file` смотрит в докрут СЕРВИСА (DOM-F2).
    expect(subroutes[1]!.match).toEqual([
      {
        path: ['/_astro/*'],
        file: {
          root: join(ctx.baseDir, 'current', 'web', 'dist/client'),
          try_files: ['{http.request.uri.path}'],
        },
      },
    ]);
    expect(subroutes[1]!.handle[0]).toMatchObject({
      response: { set: { 'Cache-Control': ['public, max-age=600'] } },
    });
    // rootDir-aware: the docroot sits under the SERVICE's root, not the repo's.
    expect(subroutes[1]!.handle[1]).toMatchObject({
      root: join(ctx.baseDir, 'current', 'web', 'dist/client'),
    });
    expect((subroutes[1]!.handle[1] as { pass_thru?: boolean }).pass_thru).toBeUndefined();

    const current = readlinkSync(join(ctx.baseDir, 'current'));
    expect(statSync(join(current, 'web/dist/client/_astro/app.css')).mode & 0o004).toBe(0o004);
    expect(statSync(join(current, 'web/dist/server/entry.mjs')).mode & 0o007).toBe(0);
  });

  it('rolls back ALL and removes the newly-created service when it fails to restart', async () => {
    const name = `ms-rb-${Date.now()}`;
    const ctx = setup(name);

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      // Deploy 1: web only. This is the "previous release" we must roll back to.
      const webSha = commitFiles(
        { 'web/server.js': WEB_SERVER, 'frostdeploy.json': multiConfig(false) },
        'web only',
      );
      await deploy(ctx, webSha);
      const goodCurrent = readlinkSync(join(ctx.baseDir, 'current'));

      // Deploy 2: adds bot (created THIS deploy) whose restart fails hard.
      const botSha = commitFiles(
        {
          'web/server.js': WEB_SERVER,
          'bot/bot.js': BOT_SCRIPT,
          'frostdeploy.json': multiConfig(true),
        },
        'add failing bot',
      );
      process.env.FD_STUB_FAIL_RESTART = `fd-${name}-bot`;
      try {
        await expect(deploy(ctx, botSha)).rejects.toThrow();
      } finally {
        delete process.env.FD_STUB_FAIL_RESTART;
      }

      // Symlink rolled back to the previous (web-only) release.
      expect(readlinkSync(join(ctx.baseDir, 'current'))).toBe(goodCurrent);

      // The newly-created bot unit + row were removed; web survives.
      expect(existsSync(join(base, 'units', `fd-${name}-bot.service`))).toBe(false);
      expect(existsSync(join(base, 'units', `fd-${name}-web.service`))).toBe(true);
      const rows = svcRows(ctx);
      expect(rows.some((r) => r.name === 'bot')).toBe(false);
      expect(rows.some((r) => r.name === 'web')).toBe(true);

      // web unit was restarted during rollback (previous service set).
      const calls = readFileSync(callLog, 'utf8');
      expect(calls).toContain(`systemctl restart fd-${name}-web`);
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }
  });

  it('rollback stops (not restarts) a pre-existing service the previous release never contained', async () => {
    const name = `ms-orphan-${Date.now()}`;
    const ctx = setup(name);

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      // Deploy 1: web only — the "previous release" has no bot/ directory.
      const webSha = commitFiles(
        { 'web/server.js': WEB_SERVER, 'frostdeploy.json': multiConfig(false) },
        'web only',
      );
      await deploy(ctx, webSha);

      // An orphan obot row, as left behind by a deploy that failed BEFORE
      // activation (ensureServiceRow inserts rows up front; pre-activation
      // failures keep them). The row predates the next deploy, so rollback
      // sees obot as "previous topology" — yet no release ever contained its
      // directory, and restarting its unit could only CHDIR-crash-loop on the
      // missing path (наблюдалось вживую: Les-Mubles, 2026-08-12).
      // rootDir is unique to THIS test: the suite's origin repo accumulates
      // files across tests (commitFiles only adds), so the shared bot/ would
      // leak into this test's "web-only" release and defeat the check.
      ctx.db
        .insert(services)
        .values({
          projectId: ctx.projectId,
          serverId: 'srv1',
          name: 'obot',
          serviceName: `fd-${name}-obot`,
          runtime: 'node',
          role: 'worker',
          rootDir: 'bot-orphan',
          startCmd: 'node bot.js',
          install: 'none',
          port: null,
          status: 'error',
        })
        .run();

      // Deploy 2: web + obot; web's restart fails hard → rollback-all.
      const orphanConfig = JSON.stringify({
        services: [
          {
            name: 'web',
            runtime: 'node',
            role: 'web',
            rootDir: 'web',
            build: { command: null, install: 'none' },
            run: { command: 'node server.js', healthcheckPath: '/health' },
          },
          {
            name: 'obot',
            runtime: 'node',
            role: 'worker',
            rootDir: 'bot-orphan',
            build: { command: null, install: 'none' },
            run: { command: 'node bot.js' },
          },
        ],
      });
      const botSha = commitFiles(
        {
          'web/server.js': WEB_SERVER,
          'bot-orphan/bot.js': BOT_SCRIPT,
          'frostdeploy.json': orphanConfig,
        },
        'add obot, web restart will fail',
      );
      process.env.FD_STUB_FAIL_RESTART = `fd-${name}-web`;
      try {
        await expect(deploy(ctx, botSha)).rejects.toThrow();
      } finally {
        delete process.env.FD_STUB_FAIL_RESTART;
      }

      // The restored release has no bot-orphan/ — rollback must STOP the obot
      // unit, never restart it.
      const calls = readFileSync(callLog, 'utf8');
      expect(calls).toContain(`systemctl stop fd-${name}-obot`);
      expect(calls).not.toContain(`systemctl restart fd-${name}-obot`);
      // The pre-existing row survives (only rows CREATED by the failed deploy
      // are removed — deleting this one would also drop its service-level env).
      expect(svcRows(ctx).some((r) => r.name === 'obot')).toBe(true);
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }
  });

  it('tears down a service whose entry disappears from the file on redeploy', async () => {
    const name = `ms-td-${Date.now()}`;
    const ctx = setup(name);

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      // Deploy 1: web + bot.
      const bothSha = commitFiles(
        {
          'web/server.js': WEB_SERVER,
          'bot/bot.js': BOT_SCRIPT,
          'frostdeploy.json': multiConfig(true),
        },
        'web + bot',
      );
      await deploy(ctx, bothSha);
      expect(existsSync(join(base, 'units', `fd-${name}-bot.service`))).toBe(true);
      expect(svcRows(ctx).some((r) => r.name === 'bot')).toBe(true);

      // Deploy 2: bot dropped from the file.
      const webOnlySha = commitFiles(
        { 'web/server.js': WEB_SERVER, 'frostdeploy.json': multiConfig(false) },
        'web only now',
      );
      await deploy(ctx, webOnlySha);

      // bot unit + row gone, web still deployed.
      expect(existsSync(join(base, 'units', `fd-${name}-bot.service`))).toBe(false);
      expect(existsSync(join(base, 'units', `fd-${name}-web.service`))).toBe(true);
      const rows = svcRows(ctx);
      expect(rows.some((r) => r.name === 'bot')).toBe(false);
      expect(rows.find((r) => r.name === 'web')?.status).toBe('active');

      /**
       * И env-файл ушедшего сервиса (MS-F8, вторая половина). У сноса ДВА
       * пути — удаление через панель и исчезновение из `services[]` файла;
       * первый починен на MS-6, второй пропущен, и MS-7 показал результат:
       * юнит снят, строка удалена, а `shared/env/bot.env` остался — с правами
       * группы проекта, то есть видимый остальным его сервисам.
       *
       * Файл соседа при этом обязан уцелеть: снос должен быть точным.
       */
      expect(existsSync(join(ctx.baseDir, 'shared', 'env', 'bot.env'))).toBe(false);
      expect(existsSync(join(ctx.baseDir, 'shared', 'env', 'web.env'))).toBe(true);
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }
  });

  // ── Deferred teardown across the legacy↔multi boundary (review C1/I1) ──

  it('C1: legacy→multi with a failing build keeps the live app unit + row (teardown deferred)', async () => {
    const name = `ms-c1-${Date.now()}`;
    const ctx = setup(name);

    // Backfilled legacy project: live fd-<name> unit + 'app' row + current.
    const { appUnit, goodCurrent } = await seedLegacy(ctx);
    expect(existsSync(appUnit)).toBe(true);
    const appRow = svcRows(ctx).find((r) => r.name === 'app');
    expect(appRow?.status).toBe('active');

    // services:[{web}] whose build fails. С §9.7 строка `app` — собственный
    // сервис проекта — УСЫНОВЛЯЕТСЯ записью `web`, а не уносится в teardown;
    // упавшая сборка не должна тронуть ни её, ни живой юнит.
    const badSha = commitFiles(
      { 'web/server.js': WEB_SERVER, 'frostdeploy.json': multiConfigFailingBuild() },
      'migrate to multi, failing build',
    );
    await expect(deploy(ctx, badSha)).rejects.toThrow();

    // The build failed BEFORE activation and BEFORE the deferred teardown, so the
    // previous topology is completely intact: unit present, the row present,
    // current symlink never swapped (the C1 fix — no unrecoverable site-down).
    //
    // Строка опознаётся по id, а не по имени: с §3.51 `ensureServiceRow` пишет
    // колонку `name` из файла, и делает это В НАЧАЛЕ мультиветки — то есть
    // усыновлённая строка успевает переименоваться `app` → `web` ещё до
    // упавшей сборки. Это тот же класс, что `domain`/`buildCmd`/`sort_order`
    // (инвариант 19 карты pipeline.md: «колонка живёт ВНЕ транзакции
    // деплоя»), и на живучести сайта не сказывается никак: id, `serviceName`,
    // юнит, порт и env — прежние.
    expect(existsSync(appUnit)).toBe(true);
    const survivor = svcRows(ctx);
    expect(survivor).toHaveLength(1);
    expect(survivor[0]!.id).toBe(appRow!.id);
    expect(survivor[0]!.serviceName).toBe(`fd-${name}`);
    expect(readlinkSync(join(ctx.baseDir, 'current'))).toBe(goodCurrent);
  });

  /**
   * §9.7: миграция legacy→multi ПЕРЕИСПОЛЬЗУЕТ собственную строку проекта, а не
   * заводит вторую и не сносит первую.
   *
   * До 2026-09-03 primary-запись файла (`web`) не находила себе строку в БД (та
   * называлась исторически `app`), поэтому деплой создавал ВТОРУЮ строку с
   * юнитом `fd-<проект>-web`, а `app` уносил в teardown — с живым юнитом
   * `fd-<проект>`, выделенным портом и собственными env-переменными строки.
   * Снос отложен до УСПЕХА деплоя, так что упавший деплой оставлял двойника
   * навсегда. Теперь `resolveServices` усыновляет строку: юнит остаётся
   * `fd-<проект>` — ровно так же, как у проекта, созданного мастером с
   * `primaryServiceName` (D-P2-3, «собственный сервис проекта без суффикса»).
   */
  it('C1: legacy→multi усыновляет строку собственного сервиса — юнит не пересоздаётся (§9.7)', async () => {
    const name = `ms-c1ok-${Date.now()}`;
    const ctx = setup(name);
    const { appUnit } = await seedLegacy(ctx);
    expect(existsSync(appUnit)).toBe(true);
    const appRowId = svcRows(ctx).find((r) => r.name === 'app')?.id;
    expect(appRowId).toBeDefined();

    // Same migration, working build → succeeds through activation + healthcheck.
    const okSha = commitFiles(
      { 'web/server.js': WEB_SERVER, 'frostdeploy.json': multiConfig(false) },
      'migrate to multi, working build',
    );
    const deploymentId = await deploy(ctx, okSha);
    expect(
      ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
    ).toBe('success');

    // Живой юнит на месте, второго не появилось, строка одна — та же самая.
    expect(existsSync(appUnit)).toBe(true);
    expect(existsSync(join(base, 'units', `fd-${name}-web.service`))).toBe(false);
    const rows = svcRows(ctx);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(appRowId);
    expect(rows[0]!.serviceName).toBe(`fd-${name}`);
    expect(rows[0]!.status).toBe('active');
    // §3.51: усыновлённая строка называется так же, как запись файла. До правки
    // `ensureServiceRow` колонку `name` не писал, и панель показывала `app` —
    // юнит, порт и env при этом были верными (они висят на id/serviceName).
    expect(rows[0]!.name).toBe('web');

    // Второй деплой того же файла: строка теперь находится по ИМЕНИ, усыновление
    // больше не нужно и не срабатывает. Именно этот шов и проверяется — что
    // переименование не начинает конфликтовать с усыновлением (ни второй строки,
    // ни отказа на unique(project_id, name)).
    const again = await deploy(ctx, okSha);
    expect(ctx.db.select().from(deployments).where(eq(deployments.id, again)).get()?.status).toBe(
      'success',
    );
    const after = svcRows(ctx);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(appRowId);
    expect(after[0]!.name).toBe('web');
    expect(after[0]!.serviceName).toBe(`fd-${name}`);
    expect(existsSync(join(base, 'units', `fd-${name}-web.service`))).toBe(false);
  });

  it('I1: reverting to a SILENT file (no services[]) keeps ALL db services — db rows are authoritative', async () => {
    // NEW contract (review I-1): a silent frostdeploy.json (top-level fields, no
    // services[]) does NOT tear anything down. With >1 db row the rows are the
    // topology, so both services keep deploying. Teardown only happens when the
    // file DECLARES services[] and omits a row — see the "entry disappears from
    // the file" test above. (Previously this reverted to legacy and deleted bot.)
    const name = `ms-i1-${Date.now()}`;
    const ctx = setup(name);

    // Deploy-1 config gives BOTH services an explicit (non-null) build command
    // so their db rows persist a real command. A db row's `buildCmd: null`
    // resolves to the `npm run build` default for node (same rule the file-driven
    // multi path uses for a null db buildCmd), which the file-less test repo has
    // no package.json for — so the silent redeploy needs a real command on the row.
    const bothWithBuild = JSON.stringify({
      services: [
        {
          name: 'web',
          runtime: 'node',
          role: 'web',
          rootDir: 'web',
          build: { command: 'echo built-web', install: 'none' },
          run: { command: 'node server.js', healthcheckPath: '/health' },
        },
        {
          name: 'bot',
          runtime: 'node',
          role: 'worker',
          rootDir: 'bot',
          build: { command: 'echo built-bot', install: 'none' },
          run: { command: 'node bot.js' },
        },
      ],
    });

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      // Deploy 1: multi web + bot → two rows (web with a port, bot worker) + units.
      const multiSha = commitFiles(
        {
          'web/server.js': WEB_SERVER,
          'bot/bot.js': BOT_SCRIPT,
          'frostdeploy.json': bothWithBuild,
        },
        'multi web + bot',
      );
      await deploy(ctx, multiSha);
      expect(existsSync(join(base, 'units', `fd-${name}-bot.service`))).toBe(true);
      const botPort = svcRows(ctx).find((r) => r.name === 'bot')?.port ?? null;

      // Deploy 2: replace frostdeploy.json with a SILENT single-service config
      // (no services[]). The bot row still exists in the DB, so the DB-driven
      // multi path deploys BOTH — nothing is torn down.
      const silentSha = commitFiles(
        { 'server.js': WEB_SERVER, 'bot/bot.js': BOT_SCRIPT, 'frostdeploy.json': legacyConfig() },
        'silent file, both services stay',
      );
      const deploymentId = await deploy(ctx, silentSha);
      expect(
        ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
      ).toBe('success');

      // Both units live, both rows remain — the bot was NOT torn down, and it
      // still has no port (worker). The web service keeps its port.
      expect(existsSync(join(base, 'units', `fd-${name}-web.service`))).toBe(true);
      expect(existsSync(join(base, 'units', `fd-${name}-bot.service`))).toBe(true);
      const rows = svcRows(ctx);
      expect(rows.length).toBe(2);
      expect(rows.find((r) => r.name === 'web')?.status).toBe('active');
      expect(rows.find((r) => r.name === 'bot')?.status).toBe('active');
      expect(rows.find((r) => r.name === 'bot')?.port ?? null).toBeNull();
      void botPort;
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }
  });

  // ── FNO acceptance (review I-1): wizard-created services + NO frostdeploy.json ──

  it('FNO: wizard-created services with NO frostdeploy.json all deploy (db rows drive a multi deploy)', async () => {
    // The FNO-style flow: the wizard detects website + telegram-bot, creates
    // both rows (createProject seeds `app`, createService adds `bot`), and the
    // repo carries NO frostdeploy.json at all. Both services must deploy — the
    // bug this guards against silently tore the bot row + unit down on the first
    // deploy because a file-less repo looked like a "legacy revert".
    const name = `ms-fno-${Date.now()}`;
    // Trivial build commands (the repo has no package.json — a node service with
    // no build command would default to `npm run build` and fail); the FNO wizard
    // supplies real ones. install stays default 'auto' → no lockfile → no install.
    const ctx = setupViaCreateProject(name, {
      startCmd: 'node server.js',
      buildCmd: 'echo built-web',
    });

    // Second service: a worker bot, created through the real production entry point.
    createService(ctx.db, {
      projectId: ctx.projectId,
      name: 'bot',
      runtime: 'node',
      role: 'worker',
      rootDir: 'bot',
      buildCmd: 'echo built-bot',
      startCmd: 'node bot.js',
      install: 'none',
    });
    expect(svcRows(ctx).length).toBe(2);

    // Repo has server.js (the website) + bot/bot.js — and crucially NO frostdeploy.json.
    const sha = commitFiles(
      { 'server.js': WEB_SERVER, 'bot/bot.js': BOT_SCRIPT },
      'FNO, no config',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      const deploymentId = await deploy(ctx, sha);
      expect(
        ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
      ).toBe('success');
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }

    // BOTH services deployed: the app unit (fd-<name>, no suffix) with a PORT,
    // and the bot worker unit (fd-<name>-bot) with none. Both rows survive.
    const appUnit = join(base, 'units', `fd-${name}.service`);
    const botUnit = join(base, 'units', `fd-${name}-bot.service`);
    expect(existsSync(appUnit)).toBe(true);
    expect(existsSync(botUnit)).toBe(true);
    expect(readFileSync(appUnit, 'utf8')).toContain('Environment=PORT=');
    expect(readFileSync(botUnit, 'utf8')).not.toContain('Environment=PORT=');

    const rows = svcRows(ctx);
    expect(rows.length).toBe(2);
    expect(rows.find((r) => r.name === 'app')?.status).toBe('active');
    expect(rows.find((r) => r.name === 'app')?.port).toBe(4300);
    expect(rows.find((r) => r.name === 'bot')?.status).toBe('active');
    expect(rows.find((r) => r.name === 'bot')?.port ?? null).toBeNull();
  });

  // ── D-P2-3 regression: createProject's seeded 'app' row on a real first deploy ──

  it("D-P2-3: createProject's seeded 'app' row survives the project's first legacy deploy as keep (no dup row, no serviceName collision)", async () => {
    const name = `ms-cp-${Date.now()}`;
    const ctx = setupViaCreateProject(name);

    // createProject already seeded exactly one 'app' row before any deploy ran.
    const seeded = svcRows(ctx);
    expect(seeded.length).toBe(1);
    expect(seeded[0]?.name).toBe('app');
    expect(seeded[0]?.serviceName).toBe(`fd-${name}`); // no '-app' suffix (D-P2-3)
    expect(seeded[0]?.port).toBeNull();

    // First-ever deploy for this project: legacy frostdeploy.json, no services[].
    const sha = commitFiles(
      { 'server.js': WEB_SERVER, 'frostdeploy.json': legacyConfig() },
      `first deploy of createProject-seeded ${name}`,
    );
    const deploymentId = await deploy(ctx, sha);
    expect(
      ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
    ).toBe('success');

    // Still exactly ONE services row for the project: resolveServices' legacy
    // branch found the pre-existing 'app' row as dbServices[0] and resolved
    // action:'keep' — ensureServiceRow updated it in place instead of the
    // pipeline inserting a second row (which would collide with it on the
    // uq_services_server_service(serverId, serviceName) unique index, since
    // both would resolve to the same `fd-<name>` serviceName).
    const rows = svcRows(ctx);
    expect(rows.length).toBe(1);
    const row = rows[0]!;
    expect(row.id).toBe(seeded[0]!.id); // same row, updated — not replaced
    expect(row.name).toBe('app');
    expect(row.serviceName).toBe(`fd-${name}`);
    expect(row.status).toBe('active');
    expect(row.port).toBe(4300); // node/web: lazily allocated onto this same row

    // The unit installed under FD_UNIT_DIR carries that same fd-<name> name —
    // no second/renamed unit from a phantom duplicate row.
    const unitPath = join(base, 'units', `fd-${name}.service`);
    expect(existsSync(unitPath)).toBe(true);
    expect(readFileSync(unitPath, 'utf8')).toContain('Environment=PORT=4300');

    // The single-service projects-row mirror reflects the same port/kind.
    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.kind).toBe('node');
    expect(proj?.port).toBe(4300);
  });

  // ── D-P3-4: per-service SSE attribution (Phase 3, Task 7) ──

  it('D-P3-4: multi-service step/log events inside the per-service loop carry `service`; project-level events never do', async () => {
    const name = `ms-sse-${Date.now()}`;
    const ctx = setup(name);

    const sha = commitFiles(
      {
        'web/server.js': WEB_SERVER,
        'bot/bot.js': BOT_SCRIPT,
        'frostdeploy.json': multiConfig(true),
      },
      'multi web + bot for SSE attribution',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      const deploymentId = await deploy(ctx, sha);
      expect(
        ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
      ).toBe('success');
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }

    // Every per-service step (install/build/env/restart/healthcheck) fired a
    // running + success pair tagged with `service` for BOTH services.
    const serviceStepEvents = ctx.events.filter((e) => e.type === 'step' && e.service);
    for (const svc of ['web', 'bot']) {
      for (const stepName of ['install', 'build', 'env', 'restart', 'healthcheck']) {
        expect(
          serviceStepEvents.some(
            (e) => e.service === svc && e.step === stepName && e.status === 'running',
          ),
          `${svc} ${stepName} running`,
        ).toBe(true);
        expect(
          serviceStepEvents.some(
            (e) => e.service === svc && e.step === stepName && e.status === 'success',
          ),
          `${svc} ${stepName} success`,
        ).toBe(true);
      }
    }

    // Every per-service log line — the `[name] ` prefixed ones the loop emits
    // via `ls.log` — carries that same name in `service` (the prefix itself
    // stays in the message too — the persisted-log fallback for history).
    const serviceLogEvents = ctx.events.filter((e) => e.type === 'log' && e.service);
    expect(serviceLogEvents.length).toBeGreaterThan(0);
    for (const e of serviceLogEvents) {
      expect(e.message?.startsWith(`[${e.service}] `)).toBe(true);
    }

    // Project-level step events — the named steps that wrap the WHOLE batch
    // (install/build/env/restart/healthcheck) and the steps that are always
    // project-level (fetch/checkout/proxy/cleanup) — never carry `service`.
    const projectLevelSteps = ctx.events.filter((e) => e.type === 'step' && !e.service);
    for (const stepName of ['fetch', 'checkout', 'proxy', 'cleanup']) {
      expect(projectLevelSteps.some((e) => e.step === stepName)).toBe(true);
    }
    expect(projectLevelSteps.every((e) => e.service === undefined)).toBe(true);
  });

  it('D-P3-4: a legacy single-service deploy never sets `service` on any SSE event (byte-compat)', async () => {
    const name = `ms-legacy-sse-${Date.now()}`;
    const ctx = setup(name);

    const sha = commitFiles(
      { 'server.js': WEB_SERVER, 'frostdeploy.json': legacyConfig() },
      'legacy single-service for SSE attribution',
    );

    const deploymentId = await deploy(ctx, sha);
    expect(
      ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
    ).toBe('success');

    expect(ctx.events.length).toBeGreaterThan(0);
    expect(ctx.events.every((e) => e.service === undefined)).toBe(true);
  });
});

/**
 * Порты соседей по проекту в окружении каждого сервиса (`FD_SVC_<ИМЯ>_PORT`).
 *
 * Порт выделяет платформа, и до этого он не приезжал никуда, кроме юнита
 * самого сервиса: фронтенд, проксирующий на локальный бэкенд, не мог узнать
 * адрес соседа иначе как подсмотрев выданный порт в панели и вписав его руками
 * — заново после каждой перевыдачи.
 */
describe('deploy pipeline E2E (порты соседних сервисов)', () => {
  it('кладёт FD_SVC_<сервис>_PORT в env КАЖДОГО сервиса, а воркера в набор не берёт', async () => {
    const name = `ms-ports-${Date.now()}`;
    const ctx = setup(name);

    const sha = commitFiles(
      {
        'web/server.js': WEB_SERVER,
        'api/server.js': WEB_SERVER,
        'bot/bot.js': BOT_SCRIPT,
        'frostdeploy.json': JSON.stringify({
          services: [
            {
              name: 'web',
              runtime: 'node',
              role: 'web',
              rootDir: 'web',
              build: { command: null, install: 'none' },
              run: { command: 'node server.js', healthcheckPath: '/health' },
            },
            {
              name: 'api',
              runtime: 'node',
              role: 'web',
              rootDir: 'api',
              build: { command: null, install: 'none' },
              run: { command: 'node server.js', healthcheckPath: '/health' },
            },
            {
              name: 'bot',
              runtime: 'node',
              role: 'worker',
              rootDir: 'bot',
              build: { command: null, install: 'none' },
              run: { command: 'node bot.js' },
            },
          ],
        }),
      },
      'web + api + bot',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      const deploymentId = await deploy(ctx, sha);
      expect(
        ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
      ).toBe('success');
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }

    const rows = svcRows(ctx);
    const webPort = rows.find((r) => r.name === 'web')!.port!;
    const apiPort = rows.find((r) => r.name === 'api')!.port!;
    expect(webPort).toBeGreaterThan(0);
    expect(apiPort).toBeGreaterThan(0);
    expect(webPort).not.toBe(apiPort);
    expect(rows.find((r) => r.name === 'bot')!.port).toBeNull();

    // Каждый сервис видит порты ОБОИХ web-сервисов — включая свой собственный,
    // чтобы «адрес соседа» не зависел от того, кто из них его читает.
    for (const svc of ['web', 'api', 'bot']) {
      const env = readFileSync(join(ctx.baseDir, 'shared', 'env', `${svc}.env`), 'utf8');
      expect(env).toContain(`FD_SVC_WEB_PORT="${webPort}"`);
      expect(env).toContain(`FD_SVC_API_PORT="${apiPort}"`);
      // У воркера порта нет — переменной с пустым значением тоже быть не должно.
      expect(env).not.toContain('FD_SVC_BOT_PORT');
    }
  });
});

/**
 * Кто получает платформенный адрес проекта — решает ПОРЯДОК В ФАЙЛЕ, а не
 * время создания строк в БД.
 *
 * Живой отказ 2026-09-01 (InstaSlider): `frostdeploy.json` объявлял
 * `services[]` в порядке `web`, `api`, `worker`, но строка `web` появилась в
 * БД ПОЗЖЕ остальных (коллизия имён при создании проекта). `collectServerSites`
 * сортировал сервисы по `createdAt`, первым web-сервисом оказывался `api`, и
 * платформенный адрес `instaslider.sfotk-ai.ru` отдавал JSON бэкенда вместо
 * страниц сайта. Деплой при этом зелёный, все healthcheck'и проходят, в панели
 * ни следа — диагностируется только чтением конфига Caddy через admin-сокет.
 */
describe('deploy pipeline E2E (primary = первый web в frostdeploy.json)', () => {
  /** Два web-сервиса из разных каталогов; порядок в `services[]` задаётся вызовом. */
  function twoWebConfig(order: Array<'web' | 'api'>): string {
    const entry = (n: 'web' | 'api') => ({
      name: n,
      runtime: 'node',
      role: 'web',
      rootDir: n,
      build: { command: null, install: 'none' },
      run: { command: 'node server.js', healthcheckPath: '/health' },
    });
    return JSON.stringify({ services: order.map(entry) });
  }

  /** Порт, на который смотрит маршрут платформенного адреса в применённом конфиге. */
  function platformRoutePort(host: string): number | null {
    const config = JSON.parse(readFileSync(caddyConfigFile, 'utf8')) as {
      apps: {
        http: {
          servers: {
            main: { routes: Array<{ match?: Array<{ host?: string[] }> }> };
          };
        };
      };
    };
    const route = config.apps.http.servers.main.routes.find((r) =>
      r.match?.[0]?.host?.includes(host),
    );
    if (!route) return null;
    const dial = /"dial":"127\.0\.0\.1:(\d+)"/.exec(JSON.stringify(route));
    return dial ? Number(dial[1]) : null;
  }

  it('отдаёт платформенный адрес первому по ФАЙЛУ сервису, хотя его строка в БД моложе', async () => {
    const name = `ms-primary-${Date.now()}`;
    const ctx = setup(name);
    setSetting(ctx.db, 'platform_domain', 'obrazz-ai.ru');

    // `api` заведён ДО деплоя (мастер/API панели) — его строка старше. `web`
    // родится только на этом деплое, то есть по `createdAt` он последний.
    createService(ctx.db, {
      projectId: ctx.projectId,
      name: 'api',
      runtime: 'node',
      role: 'web',
      rootDir: 'api',
      buildCmd: null,
      startCmd: 'node server.js',
      install: 'none',
      healthcheckPath: '/health',
    });

    const sha = commitFiles(
      {
        'web/server.js': WEB_SERVER,
        'api/server.js': WEB_SERVER,
        'frostdeploy.json': twoWebConfig(['web', 'api']),
      },
      'web first in file, api first in db',
    );
    await deploy(ctx, sha);

    const rows = svcRows(ctx);
    const web = rows.find((r) => r.name === 'web')!;
    const api = rows.find((r) => r.name === 'api')!;
    expect(web.port).toBeGreaterThan(0);
    expect(api.port).toBeGreaterThan(0);
    expect(web.port).not.toBe(api.port);
    // Предпосылка сценария: строка api действительно старше строки web.
    expect(rows.indexOf(api)).toBeLessThan(rows.indexOf(web));

    // Платформенный адрес — на web, не на api.
    expect(platformRoutePort(`${name}.obrazz-ai.ru`)).toBe(web.port);
    // Зеркало в projects (панель всё ещё односервисная) — тот же ответ.
    expect(ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get()?.port).toBe(
      web.port,
    );
    // ROADMAP §9.3: своего домена у api нет, но платформенный поддомен есть —
    // раньше он не отвечал нигде, хотя деплоился и слушал порт. Главное, что
    // адрес ПРОЕКТА ему по-прежнему не достаётся.
    expect(platformRoutePort(`api.${name}.obrazz-ai.ru`)).toBe(api.port);
  });

  it('перестановка services[] переносит платформенный адрес: старого маршрута не остаётся', async () => {
    const name = `ms-primary-swap-${Date.now()}`;
    const ctx = setup(name);
    setSetting(ctx.db, 'platform_domain', 'obrazz-ai.ru');
    const host = `${name}.obrazz-ai.ru`;

    const first = commitFiles(
      {
        'web/server.js': WEB_SERVER,
        'api/server.js': WEB_SERVER,
        'frostdeploy.json': twoWebConfig(['web', 'api']),
      },
      'primary = web',
    );
    await deploy(ctx, first);

    const rows = svcRows(ctx);
    const webPort = rows.find((r) => r.name === 'web')!.port!;
    const apiPort = rows.find((r) => r.name === 'api')!.port!;
    expect(platformRoutePort(host)).toBe(webPort);

    // Владелец меняет порядок в файле — api становится первым web-сервисом.
    const second = commitFiles(
      { 'frostdeploy.json': twoWebConfig(['api', 'web']) },
      'primary = api',
    );
    const deploymentId = await deploy(ctx, second);

    // Маршрут переехал целиком: адрес ПРОЕКТА смотрит на api…
    expect(platformRoutePort(host)).toBe(apiPort);
    // …а web, став не-primary, отвечает только на своём поддоменe (§9.3) —
    // на адресе проекта его больше нет.
    expect(platformRoutePort(`web.${name}.obrazz-ai.ru`)).toBe(webPort);
    expect(platformRoutePort(`api.${name}.obrazz-ai.ru`)).toBeNull();
    // Порты сервисам не перевыдавались — переехал именно primary.
    const after = svcRows(ctx);
    expect(after.find((r) => r.name === 'web')!.port).toBe(webPort);
    expect(after.find((r) => r.name === 'api')!.port).toBe(apiPort);

    // Смена primary видна в логе деплоя — иначе переезд адреса молчалив.
    const log = ctx.db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.deploymentId, deploymentId))
      .all()
      .map((r) => r.chunk)
      .join('\n');
    expect(log).toContain('Primary service changed: web → api');

    // Порядок обхода сервисов по-прежнему файловый — сначала api, потом web.
    expect(log.indexOf('[api] ')).toBeLessThan(log.indexOf('[web] '));
  });

  /**
   * §3.51: «прежний главный» считается по тем же строкам, что видит
   * `collectServerSites`, — то есть БЕЗ остановленных.
   *
   * Сервис, погашенный владельцем, адреса не держит: Caddy рендерится из строк
   * БД с `ne(services.status, 'stopped')`. А `previousPrimary` читал ВСЕ строки
   * подряд, и деплой сообщал о «смене», которой не было: адрес и до, и после
   * лежал на одном и том же живом сервисе. Маршрут при этом всегда был верным
   * — врал ровно журнал, ради которого строка и заводилась.
   */
  it('не считает прежним главным остановленный сервис (§3.51)', async () => {
    const name = `ms-primary-stopped-${Date.now()}`;
    const ctx = setup(name);
    setSetting(ctx.db, 'platform_domain', 'obrazz-ai.ru');
    const host = `${name}.obrazz-ai.ru`;

    const first = commitFiles(
      {
        'web/server.js': WEB_SERVER,
        'api/server.js': WEB_SERVER,
        'frostdeploy.json': twoWebConfig(['web', 'api']),
      },
      'primary = web',
    );
    await deploy(ctx, first);

    const web = svcRows(ctx).find((r) => r.name === 'web')!;
    const api = svcRows(ctx).find((r) => r.name === 'api')!;
    expect(platformRoutePort(host)).toBe(web.port);

    // Владелец гасит web. С этого момента адрес проекта держит api —
    // `collectServerSites` остановленную строку в пул не берёт.
    ctx.db.update(services).set({ status: 'stopped' }).where(eq(services.id, web.id)).run();

    // Следующий деплой ставит api первым в файле. Прежним главным он обязан
    // считать api (единственный живой), а не остановленный web, — то есть
    // смены нет и строки в логе быть не должно.
    const second = commitFiles(
      { 'frostdeploy.json': twoWebConfig(['api', 'web']) },
      'primary = api, web остановлен',
    );
    const deploymentId = await deploy(ctx, second);
    const log = ctx.db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.deploymentId, deploymentId))
      .all()
      .map((r) => r.chunk)
      .join('\n');
    expect(log).not.toContain('Primary service changed');
    // Адрес и правда никуда не переезжал: он был на api ещё до этого деплоя.
    expect(platformRoutePort(host)).toBe(api.port);
  });
});

/**
 * Несколько сервисов в ОДНОМ каталоге приложения (`rootDir` не задан ни у
 * кого) — обязательная топология для pnpm-workspace: воркспейс ставится только
 * из корня репозитория, в `apps/*` своих lock-файлов нет.
 *
 * Два следствия, которые до этого работали неправильно:
 *   - `<appDir>/.env` перелинковывался по кругу, и побеждал ПОСЛЕДНИЙ сервис в
 *     списке: приложение, читающее `.env` из cwd через dotenv, тихо получало
 *     окружение соседа (рантайм через `EnvironmentFile` при этом здоров, от
 *     чего баг только незаметнее);
 *   - установка зависимостей шла по разу на сервис в одном и том же каталоге:
 *     второй и третий `install` — почти no-op, но это минуты каждого деплоя.
 */
describe('deploy pipeline E2E (общий appDir у нескольких сервисов)', () => {
  /** Зависимость едет вендоренным тарболлом: тест обязан работать без сети. */
  function vendorTarball(dir = ''): void {
    const pkgDir = join(originRepo, '.vendor-src', 'package');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), '{"name":"ld","version":"1.0.0"}');
    writeFileSync(join(pkgDir, 'index.js'), 'module.exports = 1;\n');
    mkdirSync(join(originRepo, dir), { recursive: true });
    execFileSync('tar', [
      '-czf',
      join(originRepo, dir, 'ld-1.0.0.tgz'),
      '-C',
      join(pkgDir, '..'),
      'package',
    ]);
    rmSync(join(originRepo, '.vendor-src'), { recursive: true, force: true });
  }

  /** package.json + lock с одной вендоренной зависимостью — в указанном каталоге. */
  function packageFiles(dir = ''): Record<string, string> {
    const prefix = dir ? `${dir}/` : '';
    return {
      [`${prefix}package.json`]: JSON.stringify({
        name: 'sharedroot',
        version: '1.0.0',
        private: true,
        dependencies: { ld: 'file:ld-1.0.0.tgz' },
      }),
      [`${prefix}package-lock.json`]: JSON.stringify({
        name: 'sharedroot',
        version: '1.0.0',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'sharedroot', version: '1.0.0', dependencies: { ld: 'file:ld-1.0.0.tgz' } },
          'node_modules/ld': { version: '1.0.0', resolved: 'file:ld-1.0.0.tgz' },
        },
      }),
    };
  }

  /** Три сервиса без rootDir: два web + воркер, все из корня релиза. */
  function sharedRootConfig(): string {
    return JSON.stringify({
      services: [
        {
          name: 'web',
          runtime: 'node',
          role: 'web',
          build: { command: 'test -f node_modules/ld/index.js', install: 'auto' },
          run: { command: 'node server.js', healthcheckPath: '/health' },
        },
        {
          name: 'api',
          runtime: 'node',
          role: 'web',
          build: { command: 'test -f node_modules/ld/index.js', install: 'auto' },
          run: { command: 'node api.js', healthcheckPath: '/health' },
        },
        {
          name: 'worker',
          runtime: 'node',
          role: 'worker',
          build: { command: 'test -f node_modules/ld/index.js', install: 'auto' },
          run: { command: 'node worker.js' },
        },
      ],
    });
  }

  it('не линкует .env в общий каталог и ставит зависимости один раз на всех', async () => {
    const name = `ms-shared-${Date.now()}`;
    const ctx = setup(name);

    vendorTarball();
    const sha = commitFiles(
      {
        ...packageFiles(),
        'server.js': WEB_SERVER,
        'api.js': WEB_SERVER,
        'worker.js': BOT_SCRIPT,
        'frostdeploy.json': sharedRootConfig(),
      },
      'three services, one app dir',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    let deploymentId: string;
    try {
      deploymentId = await deploy(ctx, sha);
      expect(
        ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
      ).toBe('success');
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }

    const log = ctx.db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.deploymentId, deploymentId))
      .all()
      .map((r) => r.chunk)
      .join('\n');

    // ── .env: симлинка нет вовсе, и в логе каждого обделённого сервиса
    //    написано, почему (окружение приезжает через EnvironmentFile).
    const current = readlinkSync(join(ctx.baseDir, 'current'));
    expect(existsSync(join(current, '.env'))).toBe(false);
    for (const svc of ['web', 'api', 'worker']) {
      expect(log).toContain(`[${svc}] Симлинк .env не создан`);
      // Файлы окружения при этом у каждого свои и на месте.
      expect(existsSync(join(ctx.baseDir, 'shared', 'env', `${svc}.env`))).toBe(true);
    }
    // Юниты читают своё окружение из shared/env/<сервис>.env, а не из .env.
    expect(readFileSync(join(base, 'units', `fd-${name}-api.service`), 'utf8')).toContain(
      join(ctx.baseDir, 'shared', 'env', 'api.env'),
    );

    // ── install: ровно один прогон менеджера на всех троих. `Package manager:
    //    npm` печатает installOneService на каждый реальный вызов, `added N
    //    packages` — сам npm; вторая строка ловит случай, когда установка
    //    всё-таки запустилась, но ничего не сказала о себе в лог пайплайна.
    expect(log.match(/Package manager: npm/g)).toHaveLength(1);
    expect(log.match(/added \d+ package/g)).toHaveLength(1);
    for (const svc of ['api', 'worker']) {
      expect(log).toContain(`[${svc}] Зависимости уже установлены сервисом web`);
    }
    // И один общий слот кэша, а не по слоту на сервис.
    expect(readdirSync(join(ctx.baseDir, 'shared', '.cache', 'deps'))).toEqual(['web']);
    // Сборка каждого сервиса при этом видела зависимости через симлинк —
    // build.command падает, если node_modules/ld/index.js нет.
    expect(lstatSync(join(current, 'node_modules')).isSymbolicLink()).toBe(true);
  }, 120_000);

  /**
   * `FD_BUILD_CACHE_DIR` дубликата обязан указывать туда же, куда ведут
   * симлинки в общем каталоге.
   *
   * Симлинки кэша фреймворка (`node_modules/.astro/assets`, `.next/cache`, …)
   * создаёт ВЛАДЕЛЕЦ установки, в свой корень `framework/<владелец>`, и для
   * дубликата шаг линковки пропускается. Если бы переменная при этом
   * продолжала называть `framework/<дубликат>`, две половины одного кэша
   * разъехались бы молча: фреймворк из встроенного списка писал бы по
   * симлинку, а проект, использующий переменную как escape hatch, — в пустой
   * соседний каталог.
   *
   * Проверяется под изоляцией сборки (FD_BUILD_HELPER): только там окружение
   * сборки наблюдаемо — стаб печатает кадр stdin строкой в callLog.
   */
  it('отдаёт дубликату кэш фреймворка того сервиса, который ставил зависимости', async () => {
    const name = `ms-fcache-${Date.now()}`;
    const ctx = setup(name);

    const savedBuildHelper = process.env.FD_BUILD_HELPER;
    process.env.FD_BUILD_HELPER = join(stubDir, 'fd-run-build');
    makeStub(
      'fd-run-build',
      envFrameStubPrelude(callLog) +
        'cd "$2" || exit 1\nshift 2\nenv ${ENVP[@]+"${ENVP[@]}"} "$@" bash\n',
    );
    writeFileSync(callLog, '');

    vendorTarball('app');
    const sha = commitFiles(
      {
        ...packageFiles('app'),
        'app/server.js': WEB_SERVER,
        'app/worker.js': BOT_SCRIPT,
        'frostdeploy.json': JSON.stringify({
          services: [
            {
              name: 'web',
              runtime: 'node',
              role: 'web',
              rootDir: 'app',
              build: { command: 'test -f node_modules/ld/index.js', install: 'auto' },
              run: { command: 'node server.js', healthcheckPath: '/health' },
            },
            {
              name: 'worker',
              runtime: 'node',
              role: 'worker',
              rootDir: 'app',
              build: { command: 'test -f node_modules/ld/index.js', install: 'auto' },
              run: { command: 'node worker.js' },
            },
          ],
        }),
      },
      'two services sharing one app dir (framework cache)',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      const deploymentId = await deploy(ctx, sha);
      expect(
        ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
      ).toBe('success');
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
      if (savedBuildHelper === undefined) delete process.env.FD_BUILD_HELPER;
      else process.env.FD_BUILD_HELPER = savedBuildHelper;
    }

    // Все прогоны сборщика этого деплоя (install и build обоих сервисов)
    // назвали ОДИН каталог кэша — корень владельца установки.
    const cacheDirs = new Set(
      readFileSync(callLog, 'utf8')
        .split('\n')
        .filter((l) => l.startsWith('fd-run-build-env '))
        .map((l) => /FD_BUILD_CACHE_DIR=(\S+)/.exec(l)?.[1])
        .filter((v): v is string => v !== undefined),
    );
    expect([...cacheDirs]).toEqual([join(ctx.baseDir, 'shared', '.cache', 'framework', 'web')]);
  }, 120_000);

  /**
   * «Один каталог» — это про каталог, а не про строку.
   *
   * Схемы `rootDir` (файловая и панельная) запрещают `..` и ведущий слэш, но
   * пропускают хвостовой: `"apps/web"` и `"apps/web/"` — два законных
   * написания ОДНОГО каталога. Обе гарантии общего appDir висят на строковом
   * равенстве, поэтому без канонизации (`serviceAppDir`) дедупликация просто
   * промахнулась бы, а `.env`-симлинк снова перетёр бы соседа — то есть тихий
   * обмен окружениями вернулся бы через написание пути.
   */
  it('считает "apps/web" и "apps/web/" одним каталогом, а не двумя', async () => {
    const name = `ms-slash-${Date.now()}`;
    const ctx = setup(name);

    vendorTarball('apps/web');
    const sha = commitFiles(
      {
        ...packageFiles('apps/web'),
        'apps/web/server.js': WEB_SERVER,
        'apps/web/worker.js': BOT_SCRIPT,
        'frostdeploy.json': JSON.stringify({
          services: [
            {
              name: 'web',
              runtime: 'node',
              role: 'web',
              rootDir: 'apps/web',
              build: { command: 'test -f node_modules/ld/index.js', install: 'auto' },
              run: { command: 'node server.js', healthcheckPath: '/health' },
            },
            {
              name: 'worker',
              runtime: 'node',
              role: 'worker',
              // Тот же каталог, другое написание — вот и вся разница.
              rootDir: 'apps/web/',
              build: { command: 'test -f node_modules/ld/index.js', install: 'auto' },
              run: { command: 'node worker.js' },
            },
          ],
        }),
      },
      'two services, one dir spelled two ways',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    let deploymentId: string;
    try {
      deploymentId = await deploy(ctx, sha);
      expect(
        ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
      ).toBe('success');
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }

    const log = ctx.db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.deploymentId, deploymentId))
      .all()
      .map((r) => r.chunk)
      .join('\n');

    // Симлинка нет, и оба сервиса знают почему.
    const current = readlinkSync(join(ctx.baseDir, 'current'));
    expect(existsSync(join(current, 'apps', 'web', '.env'))).toBe(false);
    for (const svc of ['web', 'worker']) {
      expect(log).toContain(`[${svc}] Симлинк .env не создан`);
    }
    // Установка одна на двоих.
    expect(log.match(/Package manager: npm/g)).toHaveLength(1);
    expect(log).toContain('[worker] Зависимости уже установлены сервисом web');
    // Хвостовой слэш не доехал ни до одного пути: ни до рабочего каталога
    // юнита, ни до каталога, в котором лежат зависимости.
    const unit = readFileSync(join(base, 'units', `fd-${name}-worker.service`), 'utf8');
    expect(unit).toContain(`WorkingDirectory=${join(ctx.baseDir, 'current', 'apps', 'web')}\n`);
    expect(lstatSync(join(current, 'apps', 'web', 'node_modules')).isSymbolicLink()).toBe(true);
  }, 120_000);
});

/**
 * Владение слотами кэша зависимостей в МНОГОСЕРВИСНОМ деплое.
 *
 * 13.08.2026 лёг именно многосервисный проект: сайт и два python-бота, три
 * слота в одном деплое. Кэш вынес зависимости в
 * shared/.cache/deps/<service>/<key> и подставил в релиз симлинк, но слоты
 * остались 0750 fd-<project> — во владении СБОРЩИКА, — а юниты сервисов
 * работают от другого пользователя и не смогли прочитать свои зависимости по
 * симлинку (`Cannot find package 'piccolore'`).
 *
 * Каталог релиза этой беды не знал: его панель забирает себе через
 * `fd-create-user --build-reclaim`. Здесь проверяется, что через тот же
 * возврат проходит слот КАЖДОГО сервиса — многосервисная ветка пайплайна
 * отдельная от одиночной, и на ней это и упало. Блок гоняется под изоляцией
 * сборки (FD_BUILD_HELPER): без неё слотами и так владеет панель.
 */
describe('deploy pipeline E2E (dependency cache ownership, multiservice)', () => {
  let savedBuildHelper: string | undefined;

  beforeEach(() => {
    savedBuildHelper = process.env.FD_BUILD_HELPER;
    process.env.FD_BUILD_HELPER = join(stubDir, 'fd-run-build');
    // Тот же стенд, что у соседнего блока build-time env: `fd-run-build
    // --env-stdin <user> <cwd>` с кадром окружения и скриптом на stdin,
    // выполняемый текущим пользователем.
    makeStub(
      'fd-run-build',
      envFrameStubPrelude(callLog) +
        'cd "$2" || exit 1\nshift 2\nenv ${ENVP[@]+"${ENVP[@]}"} "$@" bash\n',
    );
    writeFileSync(callLog, '');
  });

  afterEach(() => {
    if (savedBuildHelper === undefined) delete process.env.FD_BUILD_HELPER;
    else process.env.FD_BUILD_HELPER = savedBuildHelper;
  });

  /**
   * Зависимость едет вендоренным тарболлом в каталог сервиса: тест обязан
   * работать без сети, а пустой `npm ci` каталога node_modules не создаёт
   * вовсе — кэшировать было бы нечего, и тест бы ничего не проверял.
   */
  function vendorTarball(rootDir: string): void {
    const pkgDir = join(originRepo, '.vendor-src', 'package');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), '{"name":"ld","version":"1.0.0"}');
    writeFileSync(join(pkgDir, 'index.js'), 'module.exports = 1;\n');
    mkdirSync(join(originRepo, rootDir), { recursive: true });
    execFileSync('tar', [
      '-czf',
      join(originRepo, rootDir, 'ld-1.0.0.tgz'),
      '-C',
      join(pkgDir, '..'),
      'package',
    ]);
    rmSync(join(originRepo, '.vendor-src'), { recursive: true, force: true });
  }

  function serviceFiles(name: string, rootDir: string): Record<string, string> {
    return {
      [`${rootDir}/package.json`]: JSON.stringify({
        name,
        version: '1.0.0',
        private: true,
        dependencies: { ld: 'file:ld-1.0.0.tgz' },
      }),
      [`${rootDir}/package-lock.json`]: JSON.stringify({
        name,
        version: '1.0.0',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name, version: '1.0.0', dependencies: { ld: 'file:ld-1.0.0.tgz' } },
          'node_modules/ld': { version: '1.0.0', resolved: 'file:ld-1.0.0.tgz' },
        },
      }),
      [`${rootDir}/bot.js`]: BOT_SCRIPT,
    };
  }

  it('возвращает панели слот КАЖДОГО сервиса, а не только первого', async () => {
    const name = `ms-depown-${Date.now()}`;
    const ctx = setup(name);

    vendorTarball('bot');
    vendorTarball('bot2');
    const sha = commitFiles(
      {
        ...serviceFiles('botdeps', 'bot'),
        ...serviceFiles('bot2deps', 'bot2'),
        'frostdeploy.json': JSON.stringify({
          services: ['bot', 'bot2'].map((n) => ({
            name: n,
            runtime: 'node',
            role: 'worker',
            rootDir: n,
            // Сборка обязана видеть зависимости через симлинк node_modules —
            // иначе кэш «работает», а сервис остаётся без зависимостей.
            build: { command: 'test -f node_modules/ld/index.js', install: 'auto' },
            run: { command: 'node bot.js' },
          })),
        }),
      },
      'two workers with cacheable dependencies',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      const deploymentId = await deploy(ctx, sha);
      expect(
        ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
      ).toBe('success');
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }

    // Пути, которые панель забрала себе: строки
    // `fd-create-user --build-reclaim <user> <path>` из журнала вызовов стабов.
    const reclaimed = readFileSync(callLog, 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('fd-create-user --build-reclaim '))
      .map((l) => l.split(' ')[3]!);

    // У каждого сервиса свой корень слотов (deps/<service>) и ровно один слот.
    for (const svc of ['bot', 'bot2']) {
      const depsRoot = join(ctx.baseDir, 'shared', '.cache', 'deps', svc);
      const keys = readdirSync(depsRoot);
      expect(keys).toHaveLength(1);
      expect(reclaimed).toContain(join(depsRoot, keys[0]!));
    }
  }, 120_000);
});

/**
 * Build-time env vars on the multiservice owner path (plan Task 3/4).
 *
 * The env MUST be scoped PER SERVICE (keyed on ls.id): a project-wide buildEnv
 * would hand service B the PUBLIC_API_URL of service A — the exact leak
 * per-service env scoping exists to prevent. And, as everywhere on this path,
 * only framework-public prefixes reach the build; a secret would reach the
 * build environment of someone else's service (§4.3).
 *
 * Runs under build isolation (FD_BUILD_HELPER) so each service's build env is
 * passed to the fd-run-build stub as the stdin env frame (QA F-2), which the
 * stub decodes into one `fd-run-build-env` line per service in callLog.
 */
describe('deploy pipeline E2E (build-time env, multiservice)', () => {
  let savedBuildHelper: string | undefined;

  beforeEach(() => {
    savedBuildHelper = process.env.FD_BUILD_HELPER;
    process.env.FD_BUILD_HELPER = join(stubDir, 'fd-run-build');
    // This suite creates no fd-run-build stub of its own (its other tests use
    // build.command:null and never isolate). Stand one up: `fd-run-build
    // --env-stdin <user> <cwd>` with the env frame + script on stdin — run it
    // as the current user with the decoded env, which is all we need to
    // capture the build environment in callLog.
    makeStub(
      'fd-run-build',
      envFrameStubPrelude(callLog) +
        'cd "$2" || exit 1\nshift 2\nenv ${ENVP[@]+"${ENVP[@]}"} "$@" bash\n',
    );
    writeFileSync(callLog, '');
  });

  afterEach(() => {
    if (savedBuildHelper === undefined) delete process.env.FD_BUILD_HELPER;
    else process.env.FD_BUILD_HELPER = savedBuildHelper;
  });

  it("scopes PUBLIC_* per service (A's does not leak into B), folds fileEnv panel-wins, and keeps secrets out", async () => {
    const name = `ms-benv-${Date.now()}`;
    const ctx = setup(name);

    // Two services, each with a build command so fd-run-build actually runs.
    // web also carries a frostdeploy.json run.env (fileEnv) to exercise the
    // panel-wins precedence: PUBLIC_X from the panel must beat the file's.
    const config = JSON.stringify({
      services: [
        {
          name: 'web',
          runtime: 'node',
          role: 'web',
          rootDir: 'web',
          build: { command: 'echo built-web', install: 'none' },
          run: {
            command: 'node server.js',
            healthcheckPath: '/health',
            env: { PUBLIC_FROM_FILE: 'fileonly', PUBLIC_X: 'file-web' },
          },
        },
        {
          name: 'bot',
          runtime: 'node',
          role: 'worker',
          rootDir: 'bot',
          build: { command: 'echo built-bot', install: 'none' },
          run: { command: 'node bot.js' },
        },
      ],
    });

    // Panel-configured, per-service env. Resolved by service name (looked up
    // from the row the pipeline created) since ls.id is assigned during deploy.
    ctx.deps.getEnvVars = (_projectId, serviceId) => {
      if (!serviceId) return [];
      const row = ctx.db.select().from(services).where(eq(services.id, serviceId)).get();
      if (row?.name === 'web') return [{ key: 'PUBLIC_X', value: 'web-panel-val' }];
      if (row?.name === 'bot') {
        return [
          { key: 'PUBLIC_X', value: 'bot-panel-val' },
          { key: 'SECRET_BAR', value: 'bot-secret-val' },
        ];
      }
      return [];
    };

    const sha = commitFiles(
      { 'web/server.js': WEB_SERVER, 'bot/bot.js': BOT_SCRIPT, 'frostdeploy.json': config },
      'multi build-time env',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      const deploymentId = await deploy(ctx, sha);
      expect(
        ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
      ).toBe('success');
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }

    // Одна строка `fd-run-build-env <cwd> <pairs…>` на сервис: окружение
    // приезжает кадром на stdin (QA F-2 — в argv его больше нет), стаб его
    // разбирает и кладёт в callLog. token[1] — это cwd (=<release>/<rootDir>).
    const buildLines = readFileSync(callLog, 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('fd-run-build-env '));
    const linesFor = (rootDir: string) =>
      buildLines.filter((l) => l.split(' ')[1]?.endsWith(`/${rootDir}`));
    const webLine = linesFor('web').join('\n');
    const botLine = linesFor('bot').join('\n');
    expect(webLine).not.toBe('');
    expect(botLine).not.toBe('');

    // web build: its own PUBLIC_X (panel wins over the file's file-web), the
    // file-only public var — and NOT bot's value, NOT any secret.
    expect(webLine).toContain('PUBLIC_X=web-panel-val');
    expect(webLine).toContain('PUBLIC_FROM_FILE=fileonly');
    expect(webLine).not.toContain('file-web'); // panel beat the file
    expect(webLine).not.toContain('bot-panel-val'); // A must not see B
    expect(webLine).not.toContain('SECRET_BAR');

    // bot build: its own PUBLIC_X — and NOT web's value, NOT its secret.
    expect(botLine).toContain('PUBLIC_X=bot-panel-val');
    expect(botLine).not.toContain('web-panel-val'); // B must not see A
    expect(botLine).not.toContain('SECRET_BAR');
    expect(botLine).not.toContain('bot-secret-val');
  });
});

/**
 * Шаг миграций БД (пункт C3 спеки `frostdeploy-issues-spec.md`, дизайн —
 * `docs/superpowers/specs/2026-09-02-db-migrations-design.md`).
 *
 * До него проект приводил схему в соответствие с кодом сам — InstaSlider
 * мигрировал при старте `api`. Пока инстанс один, это работает; при двух
 * одновременный старт даёт гонку двух миграторов на одной базе. И главное:
 * миграций не видно в логе деплоя, поэтому их провал приходит к владельцу как
 * крэш-луп сервиса, а не как отказ шага.
 *
 * Здесь проверяется ровно то, что делает шаг полезным, а не просто
 * существующим: миграция идёт с РАНТАЙМ-окружением (`DATABASE_URL` есть), в
 * каталоге НОВОГО релиза (мигрирует схему тот код, который выкатывается) и ДО
 * переключения симлинка `current` (провал не должен трогать живой сайт).
 */
describe('deploy pipeline E2E (миграции БД)', () => {
  let savedBuildHelper: string | undefined;

  beforeEach(() => {
    savedBuildHelper = process.env.FD_BUILD_HELPER;
    process.env.FD_BUILD_HELPER = join(stubDir, 'fd-run-build');
    makeStub(
      'fd-run-build',
      envFrameStubPrelude(callLog) +
        'cd "$2" || exit 1\nshift 2\nenv ${ENVP[@]+"${ENVP[@]}"} "$@" bash\n',
    );
    writeFileSync(callLog, '');
  });

  afterEach(() => {
    if (savedBuildHelper === undefined) delete process.env.FD_BUILD_HELPER;
    else process.env.FD_BUILD_HELPER = savedBuildHelper;
  });

  function giveMigrationUser(ctx: TestCtx): void {
    ctx.db
      .update(projects)
      .set({ unixUser: deriveUnixUser(ctx.name) })
      .where(eq(projects.id, ctx.projectId))
      .run();
  }

  /**
   * Команда миграции, которая ЗАПИСЫВАЕТ протокол о самой себе: рабочий
   * каталог, увиденный `DATABASE_URL` и то, куда в этот момент показывает
   * симлинк `current`. Последнее — главное: оно доказывает, что миграция
   * прошла ДО активации, а не после.
   */
  function migrateProbe(baseDir: string): string {
    const current = join(baseDir, 'current');
    // Путь едет ВНУТРЬ `node -e "…"`, поэтому JS-строка берётся в одинарные
    // кавычки:двойные закрыли бы аргумент шелла посередине. Путь из
    // mkdtemp кавычек не содержит.
    return (
      `node -e "const fs=require('fs');const c='${current}';` +
      `fs.writeFileSync(process.env.MIGRATE_MARKER,JSON.stringify({` +
      `cwd:process.cwd(),db:process.env.DATABASE_URL||null,` +
      `current:fs.existsSync(c)?fs.readlinkSync(c):null}))"`
    );
  }

  function migrateConfig(migrate: string | null): string {
    return JSON.stringify({
      services: [
        {
          name: 'api',
          runtime: 'node',
          role: 'worker',
          rootDir: 'api',
          build: { command: null, install: 'none' },
          run: { command: 'node bot.js', ...(migrate ? { migrate } : {}) },
        },
      ],
    });
  }

  it('мигрирует в каталоге нового релиза, с рантайм-окружением и ДО активации', async () => {
    const name = `ms-migrate-${Date.now()}`;
    const ctx = setup(name);
    giveMigrationUser(ctx);
    const marker = join(base, `${name}.json`);
    ctx.deps.getEnvVars = () => [
      { key: 'DATABASE_URL', value: 'postgres://u:p@127.0.0.1:5432/fdb_x' },
      { key: 'MIGRATE_MARKER', value: marker },
    ];

    const cfg = migrateConfig(migrateProbe(ctx.baseDir));
    const sha1 = commitFiles(
      { 'api/bot.js': BOT_SCRIPT, 'frostdeploy.json': cfg },
      'service with migrations',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      await deploy(ctx, sha1);
      const releaseOne = readlinkSync(join(ctx.baseDir, 'current'));

      const sha2 = commitFiles({ 'api/bot.js': `${BOT_SCRIPT}\n// v2` }, 'second release');
      const deploymentId = await deploy(ctx, sha2);
      expect(
        ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
      ).toBe('success');

      const releaseTwo = readlinkSync(join(ctx.baseDir, 'current'));
      expect(releaseTwo).not.toBe(releaseOne);

      const probe = JSON.parse(readFileSync(marker, 'utf8'));
      // Рантайм-окружение: build-окружение `DATABASE_URL` не содержит вовсе
      // (переменная не под публичным префиксом и не помечена buildExposed).
      expect(probe.db).toBe('postgres://u:p@127.0.0.1:5432/fdb_x');
      // Каталог НОВОГО релиза, и именно каталог своего сервиса. Сравниваем
      // РАЗЫМЕНОВАННЫЕ пути: на macOS `/var` — симлинк на `/private/var`, и
      // `process.cwd()` внутри миграции отдаёт уже разыменованный вид.
      expect(probe.cwd).toBe(realpathSync(join(releaseTwo, 'api')));
      // И самое важное: в момент миграции живым был ПРЕЖНИЙ релиз.
      expect(probe.current).toBe(releaseOne);

      const migrateSteps = ctx.events.filter(
        (e) => (e as { type?: string; step?: string }).step === 'migrate',
      );
      expect(migrateSteps.length).toBeGreaterThan(0);
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }
  }, 120_000);

  it('упавшая миграция роняет деплой и оставляет живым прежний релиз', async () => {
    const name = `ms-migrate-fail-${Date.now()}`;
    const ctx = setup(name);
    giveMigrationUser(ctx);
    ctx.deps.getEnvVars = () => [{ key: 'DATABASE_URL', value: 'postgres://u:p@h/db' }];

    const sha1 = commitFiles(
      { 'api/bot.js': BOT_SCRIPT, 'frostdeploy.json': migrateConfig(null) },
      'no migrations yet',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      await deploy(ctx, sha1);
      const releaseOne = readlinkSync(join(ctx.baseDir, 'current'));

      const sha2 = commitFiles(
        { 'frostdeploy.json': migrateConfig('exit 7') },
        'migration that fails',
      );
      // `deploy()` пробрасывает отказ пайплайна наружу — ловим его и заодно
      // проверяем, что владелец получает НАЗВАННУЮ причину, а не общий текст.
      await expect(deploy(ctx, sha2)).rejects.toThrow(/Миграция не выполнена/);

      const row = ctx.db.select().from(deployments).where(eq(deployments.commitSha, sha2)).get();
      expect(row?.status).toBe('failed');
      // Симлинк не переключался — сайт остался на прежнем релизе.
      expect(readlinkSync(join(ctx.baseDir, 'current'))).toBe(releaseOne);
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }
  }, 120_000);

  /**
   * Порядок миграций — файловый, тот же, что задаёт порядок деплоя и выбор
   * primary (инвариант 19). Двух мигрирующих сервисов платформа не запрещает:
   * сколько у проекта баз — не её дело, а вот В КАКОМ ПОРЯДКЕ их трогать —
   * ответ обязан быть один и предсказуемый, иначе миграция, зависящая от
   * соседней, ломается через раз.
   */
  it('мигрирует каждый объявивший сервис, в порядке файла', async () => {
    const name = `ms-migrate-order-${Date.now()}`;
    const ctx = setup(name);
    giveMigrationUser(ctx);
    const order = join(base, `${name}-order.txt`);
    writeFileSync(order, '');
    ctx.deps.getEnvVars = () => [{ key: 'ORDER_FILE', value: order }];

    const svc = (n: string) => ({
      name: n,
      runtime: 'node',
      role: 'worker',
      rootDir: n,
      build: { command: null, install: 'none' },
      run: {
        command: 'node bot.js',
        migrate: `sh -c 'echo ${n} >> "$ORDER_FILE"'`,
      },
    });
    // Второй в файле объявлен ПЕРВЫМ по алфавиту — если порядок вдруг
    // окажется алфавитным или по строкам БД, тест это увидит.
    const sha = commitFiles(
      {
        'zeta/bot.js': BOT_SCRIPT,
        'alpha/bot.js': BOT_SCRIPT,
        'frostdeploy.json': JSON.stringify({ services: [svc('zeta'), svc('alpha')] }),
      },
      'two migrating services',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      const deploymentId = await deploy(ctx, sha);
      expect(
        ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
      ).toBe('success');
      expect(readFileSync(order, 'utf8').trim().split('\n')).toEqual(['zeta', 'alpha']);
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }
  }, 120_000);

  /**
   * Самое опасное состояние, которое эта фича вообще создаёт: миграция прошла,
   * а деплой упал ПОЗЖЕ — на рестарте или healthcheck'е. Откат возвращает КОД
   * на прежний релиз, но схему базы платформа не отменяет и отменять не будет.
   * Прежний код остаётся один на один с новой схемой.
   *
   * Автоматики тут быть не может, поэтому единственная честная реакция —
   * сказать вслух, и это ровно то, что обещает `docs/FROSTDEPLOY-JSON.md`.
   * Молча откатиться было бы хуже, чем не откатываться вовсе: владелец увидел
   * бы «откат выполнен» и решил, что вернулся в исходное состояние.
   */
  it('после отката ПОСЛЕ успешной миграции говорит, что схема осталась впереди кода', async () => {
    const name = `ms-migrate-rollback-${Date.now()}`;
    const ctx = setup(name);
    giveMigrationUser(ctx);
    ctx.deps.getEnvVars = () => [{ key: 'DATABASE_URL', value: 'postgres://u:p@h/db' }];

    const svc = (migrate: string | null) =>
      JSON.stringify({
        services: [
          {
            name: 'web',
            runtime: 'node',
            role: 'web',
            rootDir: 'web',
            build: { command: null, install: 'none' },
            run: {
              command: 'node server.js',
              healthcheckPath: '/health',
              ...(migrate ? { migrate } : {}),
            },
          },
        ],
      });

    const sha1 = commitFiles(
      { 'web/server.js': WEB_SERVER, 'frostdeploy.json': svc(null) },
      'release without migrations',
    );
    await deploy(ctx, sha1);
    const releaseOne = readlinkSync(join(ctx.baseDir, 'current'));

    const sha2 = commitFiles({ 'frostdeploy.json': svc('true') }, 'release with migrations');
    // Рестарт падает уже ПОСЛЕ успешной миграции — это и есть разбираемый случай.
    process.env.FD_STUB_FAIL_RESTART = `fd-${name}-web`;
    try {
      await expect(deploy(ctx, sha2)).rejects.toThrow();
    } finally {
      delete process.env.FD_STUB_FAIL_RESTART;
    }

    const row = ctx.db.select().from(deployments).where(eq(deployments.commitSha, sha2)).get();
    const log = ctx.db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.deploymentId, row!.id))
      .all()
      .map((l) => l.chunk)
      .join('\n');

    // Код действительно вернулся.
    expect(readlinkSync(join(ctx.baseDir, 'current'))).toBe(releaseOne);
    // И владельцу сказано, что база — нет.
    expect(log).toContain('СХЕМА базы осталась мигрированной');
    expect(log).toContain('web');
  }, 120_000);

  it('проект без run.migrate не порождает шаг migrate вовсе', async () => {
    const name = `ms-nomigrate-${Date.now()}`;
    const ctx = setup(name);

    const sha = commitFiles(
      { 'api/bot.js': BOT_SCRIPT, 'frostdeploy.json': migrateConfig(null) },
      'no migrations',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      const deploymentId = await deploy(ctx, sha);
      expect(
        ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
      ).toBe('success');
      expect(ctx.events.filter((e) => (e as { step?: string }).step === 'migrate')).toEqual([]);
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }
  }, 120_000);
});

/**
 * §8.7 — `shared/data` обязан быть достижим ОТТУДА, откуда приложение реально
 * работает.
 *
 * Симлинк `data` вешался только в КОРЕНЬ релиза, а `WorkingDirectory` юнита —
 * это `current/<rootDir>`. Для монорепо это разные каталоги: приложение,
 * пишущее в относительный `data/`, попадало ВНУТРЬ каталога релиза, а
 * следующий деплой создавал новый каталог — записи исчезали молча, без единой
 * ошибки в логе. Поймано на переносе FNO (`rootDir: "website"`, заявки в
 * `data/leads.jsonl`).
 *
 * `shared/data` остаётся ОДИН на проект (как и был): сервисы одного проекта
 * делят его, а не получают по своему — каталог живёт в `projectPaths`, не в
 * строке сервиса. Общий каталог здесь не лотерея, в отличие от `.env`
 * (инвариант 17): цель ссылки у всех одна и та же, `ln -sfn` идемпотентен.
 */
describe('deploy pipeline E2E (shared/data из каталога сервиса, §8.7)', () => {
  const savedSettle = process.env.FD_WORKER_SETTLE_MS;

  beforeEach(() => {
    process.env.FD_WORKER_SETTLE_MS = '0';
  });
  afterEach(() => {
    if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
    else process.env.FD_WORKER_SETTLE_MS = savedSettle;
  });

  it('линкует shared/data в каталог КАЖДОГО сервиса, и записи переживают деплой', async () => {
    const name = `ms-shared-data-${Date.now()}`;
    const ctx = setup(name);
    const sha = commitFiles(
      {
        'web/server.js': WEB_SERVER,
        'bot/bot.js': BOT_SCRIPT,
        'frostdeploy.json': multiConfig(true),
      },
      'shared data (multi)',
    );

    await deploy(ctx, sha);

    const sharedData = join(ctx.baseDir, 'shared', 'data');
    for (const dir of ['web', 'bot']) {
      const link = join(ctx.baseDir, 'current', dir, 'data');
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(realpathSync(link)).toBe(realpathSync(sharedData));
    }

    // Приложение пишет относительным путём из своего WorkingDirectory.
    writeFileSync(join(ctx.baseDir, 'current', 'web', 'data', 'leads.jsonl'), '{"lead":1}\n');

    const sha2 = commitFiles(
      {
        'web/server.js': `${WEB_SERVER}\n// v2`,
        'bot/bot.js': BOT_SCRIPT,
        'frostdeploy.json': multiConfig(true),
      },
      'shared data (multi) v2',
    );
    await deploy(ctx, sha2);

    // Новый релиз — те же данные, а не пустой каталог внутри свежего релиза.
    expect(readFileSync(join(ctx.baseDir, 'current', 'web', 'data', 'leads.jsonl'), 'utf8')).toBe(
      '{"lead":1}\n',
    );
    expect(readFileSync(join(sharedData, 'leads.jsonl'), 'utf8')).toBe('{"lead":1}\n');
  }, 120_000);

  it('кладёт FD_SHARED_DIR в env каждого сервиса', async () => {
    const name = `ms-shared-env-${Date.now()}`;
    const ctx = setup(name);
    const sha = commitFiles(
      {
        'web/server.js': WEB_SERVER,
        'bot/bot.js': BOT_SCRIPT,
        'frostdeploy.json': multiConfig(true),
      },
      'shared dir env (multi)',
    );

    await deploy(ctx, sha);

    for (const svc of ['web', 'bot']) {
      const env = readFileSync(join(ctx.baseDir, 'shared', 'env', `${svc}.env`), 'utf8');
      expect(env).toContain(`FD_SHARED_DIR="${join(ctx.baseDir, 'shared')}"`);
    }
  }, 120_000);

  it('не трогает НАСТОЯЩИЙ data/ из репозитория и говорит об этом в логе', async () => {
    const name = `ms-repo-data-${Date.now()}`;
    const ctx = setup(name);
    const sha = commitFiles(
      {
        'web/server.js': WEB_SERVER,
        // Каталог `data/` приехал из репозитория — это данные автора сайта.
        // `ln -sfn` его не перезапишет (каталог не удалить unlink'ом), команда
        // просто упала бы и уронила деплой.
        'web/data/seed.json': '{"from":"repo"}',
        'frostdeploy.json': JSON.stringify({
          services: [
            {
              name: 'web',
              runtime: 'node',
              role: 'web',
              rootDir: 'web',
              build: { command: null, install: 'none' },
              run: { command: 'node server.js', healthcheckPath: '/health' },
            },
          ],
        }),
      },
      'repo brings its own data/',
    );

    const deploymentId = await deploy(ctx, sha);

    expect(
      ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
    ).toBe('success');
    const dataDir = join(ctx.baseDir, 'current', 'web', 'data');
    expect(lstatSync(dataDir).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(dataDir, 'seed.json'), 'utf8')).toBe('{"from":"repo"}');

    const log = ctx.db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.deploymentId, deploymentId))
      .all()
      .map((r) => r.chunk)
      .join('\n');
    expect(log).toContain('Симлинк shared/data не создан');
  }, 120_000);
});

/**
 * ROADMAP §9.5: `nodeVersion` записывается и нигде не применяется.
 *
 * Поле есть в схеме файла, в колонке `services.node_version` и в
 * `ResolvedService`, но ни в `Environment=PATH=` юнита, ни в окружение сборки
 * не попадает. Проект, написавший `"nodeVersion": "18"` на хосте с Node 22,
 * получал Node 22 и НИ СТРОЧКИ об этом — деплой зелёный, healthcheck пройден.
 * Полное управление версиями рантайма — отдельная работа; здесь проверяется
 * минимальная честная реакция: сказать вслух ровно на расхождении.
 */
describe('deploy pipeline E2E (nodeVersion объявлен, но не применяется — §9.5)', () => {
  /** Мажор, которого на этом хосте заведомо нет. Схема допускает 18/20/22/24. */
  const running = process.versions.node.split('.')[0]!;
  const other = ['18', '20', '22', '24'].find((v) => v !== running)!;

  function configWithNodeVersion(nodeVersion: string | null): string {
    return JSON.stringify({
      services: [
        {
          name: 'web',
          runtime: 'node',
          role: 'web',
          rootDir: 'web',
          ...(nodeVersion ? { nodeVersion } : {}),
          build: { command: null, install: 'none' },
          run: { command: 'node server.js', healthcheckPath: '/health' },
        },
      ],
    });
  }

  function logOf(ctx: TestCtx, deploymentId: string): string {
    return ctx.db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.deploymentId, deploymentId))
      .all()
      .map((r) => r.chunk)
      .join('\n');
  }

  it('предупреждает в логе, когда объявленная версия расходится с системной', async () => {
    const name = `ms-nodever-${Date.now()}`;
    const ctx = setup(name);
    const sha = commitFiles(
      { 'web/server.js': WEB_SERVER, 'frostdeploy.json': configWithNodeVersion(other) },
      'nodeVersion расходится с системной',
    );
    const deploymentId = await deploy(ctx, sha);

    expect(
      ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
    ).toBe('success');
    const log = logOf(ctx, deploymentId);
    expect(log).toContain(`frostdeploy.json объявляет nodeVersion "${other}"`);
    expect(log).toContain(`а на сервере Node ${running}`);
    // Предупреждение, а не отказ: платформа честно говорит, что пойдёт дальше.
    expect(log).toContain('не переключает версию рантайма');
    // Колонка при этом пишется, как и писалась, — правка ничего не отбирает.
    expect(svcRows(ctx).find((r) => r.name === 'web')?.nodeVersion).toBe(other);
  }, 120_000);

  it('молчит, когда версию никто не объявил (инвариант 7 — новых строк нет)', async () => {
    const name = `ms-nodever-silent-${Date.now()}`;
    const ctx = setup(name);
    const sha = commitFiles(
      { 'web/server.js': WEB_SERVER, 'frostdeploy.json': configWithNodeVersion(null) },
      'без nodeVersion',
    );
    const deploymentId = await deploy(ctx, sha);
    expect(logOf(ctx, deploymentId)).not.toContain('nodeVersion');
  }, 120_000);
});
