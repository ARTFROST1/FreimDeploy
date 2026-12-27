/**
 * Task 11 (Phase 2 plan, spec §4.4 / Global Constraints): backward-compat
 * snapshot test. Hard invariant — a legacy (pre-multiservice) project, once
 * backfilled into `services` by migration 0016, MUST deploy with a
 * byte-identical systemd unit and an identical Caddy route to "how it was"
 * before the services[] model existed. No suffix on serviceName
 * (`fd-<project>`, not `fd-<project>-app`), same `shared/.env`, same port,
 * same route.
 *
 * This is deliberately test-only: it drives the REAL migration 0016 SQL
 * against a raw `projects` row that has no `services` counterpart (the exact
 * shape a pre-Phase-2 database was in), rather than re-implementing the
 * backfill mapping in test code. If any assertion here fails, that is a
 * regression in Task 8 (the multiservice deploy loop) — this test must not be
 * loosened to make it pass.
 *
 * Same "real side effects in a tmpdir" standard as deploy-pipeline.e2e.test.ts:
 * real git repo, real rsync, real symlink swap, real env file. Only
 * systemctl/sudo/curl are PATH-stubbed.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

// Same per-file budget as the sibling real-fs harnesses (deploy-pipeline /
// deploy-multiservice / guest-pipeline). These two tests run a full real deploy
// each and pass standalone in ~2s, but vitest's default 5s leaves no margin
// under full-suite parallel load.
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
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, projects, services } from '@fd/db';
import type { DbClient } from '@fd/db';
import { handleDeployJob, type PipelineDeps } from '../deploy-pipeline.js';
import { renderUnit } from '../systemd-unit.js';
import { collectServerSites } from '../../services/caddy-service.js';
import { renderCaddyConfig } from '../caddy-config.js';
import { enqueueDeploy, claimNextJob, completeJob } from '../../queue/job-queue.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
const BACKFILL_SQL = readFileSync(join(MIGRATIONS, '0016_v2-services-backfill.sql'), 'utf8');

let base: string;
let stubDir: string;
let callLog: string;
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
  base = mkdtempSync(join(tmpdir(), 'fd-compat-e2e-'));
  stubDir = join(base, 'bin');
  callLog = join(base, 'calls.log');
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
  makeStub(
    'systemctl',
    'if [ "$1" = "is-active" ]; then echo active; exit 0; fi\n' +
      'if [ "$1" = "show" ]; then printf "NRestarts=0\\nActiveState=active\\nSubState=running\\n"; exit 0; fi\n' +
      'exit 0',
  );
  // The proxy step still runs (collectServerSites -> applyCaddyConfig); this
  // test asserts on collectServerSites() directly, so the curl stub just
  // needs to succeed without inspecting what it received.
  makeStub(
    'curl',
    `# applyCaddyConfig просит у curl код ответа через -w '%{http_code}' и читает его
# со stdout (QA E-6/F-30: прежний -sf выбрасывал тело с ПРИЧИНОЙ отказа).
# Заглушка обязана это эмулировать, иначе code окажется пустым и деплой «упадёт»
# на ровном месте. Проверка ПЕРВОЙ: у health-check и у определения внешнего IP
# первый аргумент тоже -s.
for a in "$@"; do case "$a" in *http_code*) printf 200; exit 0 ;; esac; done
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

function createDb(): { db: DbClient; sqlite: Database.Database } {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return { db, sqlite };
}

interface TestEvent {
  type: string;
  step?: string;
  status?: string;
  message?: string;
  error?: string;
}

interface LegacyCtx {
  db: DbClient;
  deps: PipelineDeps;
  events: TestEvent[];
  projectId: string;
  baseDir: string;
  domain: string;
}

/**
 * Seed a project the way a PRE-Phase-2 database held it (no `services` row —
 * migration 0016 hadn't shipped yet), then replay the real 0016 backfill SQL
 * against it. `createDb()` already runs every migration including 0016
 * against an empty `projects` table, so a project inserted afterward has
 * exactly zero matching `services` rows — the same "pre-migration shape" the
 * brief calls for — until we explicitly re-run the backfill's (idempotent,
 * `WHERE NOT EXISTS`) INSERT below.
 */
function setupLegacy(kind: 'static' | 'node', name: string): LegacyCtx {
  const { db, sqlite } = createDb();
  const events: TestEvent[] = [];
  const baseDir = join(base, 'apps', name);
  const domain = `${name}.example.com`;

  db.insert(servers)
    .values({ id: 'srv1', name: 'test-server', host: '127.0.0.1', isLocal: true, status: 'online' })
    .onConflictDoNothing()
    .run();

  const projectId = `p-${name}`;
  db.insert(projects)
    .values({
      id: projectId,
      name,
      serverId: 'srv1',
      repoUrl: 'https://github.com/test/repo',
      kind,
      baseDir,
      serviceName: `fd-${name}`,
      runUser: null,
      domain,
      role: 'web',
    })
    .run();

  // Replay the REAL migration 0016 SQL — not a reimplementation of its
  // mapping — against this one new row.
  sqlite.exec(BACKFILL_SQL);

  mkdirSync(baseDir, { recursive: true });
  execFileSync('git', ['clone', originRepo, join(baseDir, 'src')], { encoding: 'utf8' });

  const deps: PipelineDeps = {
    db,
    resolvePrivateKey: async () => {
      throw new Error('not used for local');
    },
    getEnvVars: () => [],
    getRepoCredentials: async () => undefined,
    onEvent: (_pid, e) => events.push(e as unknown as TestEvent),
  };

  return { db, deps, events, projectId, baseDir, domain };
}

async function deploy(ctx: LegacyCtx, sha: string): Promise<void> {
  const { deploymentId } = enqueueDeploy(ctx.db, {
    projectId: ctx.projectId,
    serverId: 'srv1',
    sha,
    commitMsg: null,
    triggeredBy: 'manual',
    force: false,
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
  void deploymentId;
}

describe('legacy backward-compat snapshot (Phase 2, Task 11)', () => {
  it('Test A (node): backfilled legacy project deploys a byte-identical unit and single CaddySite', async () => {
    const name = `legacy-node-${Date.now()}`;
    const sha = commitFiles(
      {
        'server.js': 'console.log("srv")',
        'frostdeploy.json': JSON.stringify({
          kind: 'node',
          build: { command: null, install: 'none' },
          run: { command: 'node server.js', healthcheckPath: '/health' },
        }),
      },
      'legacy node app',
    );

    const ctx = setupLegacy('node', name);

    // The backfill happened exactly as spec §4.4 describes, BEFORE any deploy.
    const backfilled = ctx.db
      .select()
      .from(services)
      .where(eq(services.projectId, ctx.projectId))
      .all();
    expect(backfilled).toHaveLength(1);
    expect(backfilled[0]).toMatchObject({
      name: 'app',
      runtime: 'node',
      role: 'web',
      serviceName: `fd-${name}`, // NOT fd-<name>-app
      domain: ctx.domain,
      port: null,
      install: 'auto',
      healthcheckPath: '/',
    });

    await deploy(ctx, sha);

    const unitPath = join(base, 'units', `fd-${name}.service`);
    expect(existsSync(unitPath)).toBe(true);
    const actualUnit = readFileSync(unitPath, 'utf8');

    // Independently constructed expected unit — today's exact renderUnit
    // parameters for a legacy single-service node deploy, NOT copy-pasted
    // from the pipeline's call site.
    const expectedUnit = renderUnit({
      serviceName: `fd-${name}`,
      workingDir: `${ctx.baseDir}/current`,
      startCmd: 'node server.js',
      port: 4300, // first port of the default server range (4300-4999)
      envFilePath: `${ctx.baseDir}/shared/.env`,
      runUser: `fd-${name}`,
      expectedRunUser: `fd-${name}`,
      writablePaths: [`${ctx.baseDir}/shared`],
      runtime: 'node',
      role: 'web',
    });
    expect(actualUnit).toBe(expectedUnit);

    // Exactly the previous single CaddySite — legacy project.domain, routed
    // through the primary service, reverse-proxying to the allocated port.
    const sites = collectServerSites(ctx.db, 'srv1');
    expect(sites).toEqual([
      { domain: ctx.domain, kind: 'node', port: 4300, staticRoot: null, extraRoutes: null },
    ]);

    // F-12/F-13 (task П5 ревью, fix-wave 1): docs/map/caddy-domains.md's own
    // consequences table used to point here for "the log block renders
    // identically for a legacy site" without an actual assertion backing
    // that claim — renderCaddyConfig has no legacy/new branch (one loop over
    // `sites`, task П5's own module doc), so this closes that gap for real.
    const config = renderCaddyConfig(sites) as unknown as {
      apps: { http: { servers: { main: { logs: { logger_names: Record<string, string> } } } } };
      logging: { logs: Record<string, { writer: Record<string, unknown> }> };
    };
    const loggerKey = config.apps.http.servers.main.logs.logger_names[ctx.domain];
    expect(loggerKey).toBeDefined();
    expect(config.logging.logs[loggerKey!]!.writer).toMatchObject({
      filename: `/var/log/caddy/access-${ctx.domain.replace(/\./g, '-')}.log`,
      mode: '0640',
    });
  });

  it('Test B (static): backfilled legacy static project has no unit, the legacy file_server route, and shared/.env 0600', async () => {
    const name = `legacy-static-${Date.now()}`;
    const sha = commitFiles(
      {
        'index.src.txt': 'hello legacy',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command: 'mkdir -p dist && cp index.src.txt dist/index.html && echo BUILT',
            output: 'dist',
            install: 'none',
          },
        }),
      },
      'legacy static site',
    );

    const ctx = setupLegacy('static', name);

    const backfilled = ctx.db
      .select()
      .from(services)
      .where(eq(services.projectId, ctx.projectId))
      .all();
    expect(backfilled).toHaveLength(1);
    expect(backfilled[0]).toMatchObject({
      name: 'app',
      runtime: 'static',
      role: 'web',
      serviceName: `fd-${name}`,
      domain: ctx.domain,
      port: null,
      outputDir: 'dist',
    });

    await deploy(ctx, sha);

    // No systemd unit for a static service.
    const unitPath = join(base, 'units', `fd-${name}.service`);
    expect(existsSync(unitPath)).toBe(false);

    // file_server route at the legacy staticRoot (current/<outputDir>).
    const sites = collectServerSites(ctx.db, 'srv1');
    expect(sites).toEqual([
      {
        domain: ctx.domain,
        kind: 'static',
        port: null,
        staticRoot: `${ctx.baseDir}/current/dist`,
        extraRoutes: null,
      },
    ]);

    // shared/.env still written (legacy path), mode 0600.
    const envPath = join(ctx.baseDir, 'shared', '.env');
    expect(existsSync(envPath)).toBe(true);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
  });

  // The step sequence below is frozen from `git show
  // a6655d8:server/src/pipeline/deploy-pipeline.ts` — a6655d8 is the last
  // commit before Phase 2's Task 1 (services table) started, i.e. the actual
  // pre-Phase-2 baseline, not a guess. For a first deploy of a legacy node
  // project (kind !== static, so the node->static `reconcile` step never
  // fires), that file's `step(...)` calls run in exactly this order: fetch,
  // checkout, install, build, env, restart, healthcheck, then the
  // always-run proxy and cleanup steps. The invariant under test is
  // "unchanged vs Phase 1", not "matches the plan's guess" — it happens to
  // match the plan's guessed array too.
  const FROZEN_LEGACY_NODE_STEP_ORDER = [
    'fetch',
    'checkout',
    'install',
    'build',
    'env',
    'restart',
    'healthcheck',
    'proxy',
    'cleanup',
  ];

  it('Test C: a legacy node deploy emits the frozen Phase-1 SSE step order', async () => {
    const name = `legacy-steps-${Date.now()}`;
    const sha = commitFiles(
      {
        'server.js': 'console.log("srv")',
        'frostdeploy.json': JSON.stringify({
          kind: 'node',
          build: { command: null, install: 'none' },
          run: { command: 'node server.js', healthcheckPath: '/health' },
        }),
      },
      'legacy node steps',
    );

    const ctx = setupLegacy('node', name);
    await deploy(ctx, sha);

    const steps = ctx.events
      .filter((e) => e.type === 'step' && e.status === 'running')
      .map((e) => e.step);

    expect(steps).toEqual(FROZEN_LEGACY_NODE_STEP_ORDER);
  });
});
