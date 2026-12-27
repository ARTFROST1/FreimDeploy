/**
 * Stage 4, task 4 (docs/superpowers/plans/2026-08-15-backups-stage4-orchestration.md).
 *
 * End-to-end proof, through the REAL handleDeployJob (real local git clone,
 * real filesystem release/activate, only sudo/systemctl/curl PATH-stubbed —
 * same technique as deploy-pipeline.e2e.test.ts), that a predeploy snapshot
 * failure never blocks a deploy. The unit-level behaviour of
 * `runPredeploySnapshot` itself (mocked executor, every branch) is covered in
 * server/src/services/__tests__/backup-deploy-lock.test.ts — that file mocks
 * `../../lib/executor/index.js` at module scope, which would break this
 * file's need for the REAL local executor to run git/fs operations, hence
 * the split.
 *
 * No real backup agent (scripts/fd-backup) runs on the machine executing this
 * test, so `/var/lib/frostdeploy-backup/last-<instance>.json` never exists —
 * the predeploy snapshot's SSH/agent step is stubbed to "succeed" (systemctl
 * returns 0, same stub as the sibling e2e file) but the result-file read
 * that follows genuinely fails with ENOENT. That is a REAL failure taking a
 * REAL code path, not a mock standing in for one.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, projects, deployments, jobs, backupRuns, deploymentLogs } from '@fd/db';
import type { DbClient } from '@fd/db';
import { handleDeployJob, type PipelineDeps } from '../deploy-pipeline.js';
import { enqueueDeploy, claimNextJob, completeJob } from '../../queue/job-queue.js';
import { setEncryptedSetting } from '../../services/settings-service.js';
import { repoPasswordSettingKey } from '../../services/backup-provision.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

let base: string;
let stubDir: string;
let callLog: string;
let originRepo: string;
let savedPath: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeStub(name: string, body: string): void {
  const path = join(stubDir, name);
  writeFileSync(path, `#!/bin/bash\necho "${name} $@" >> "${callLog}"\n${body}\n`);
  chmodSync(path, 0o755);
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'fd-predeploy-e2e-'));
  stubDir = join(base, 'bin');
  callLog = join(base, 'calls.log');
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(callLog, '');

  // sudo: drop the sudo, run the rest (so the predeploy snapshot's `sudo
  // systemctl start fd-backup@...` and the pipeline's own `sudo` calls work).
  makeStub('sudo', 'exec "$@"');
  // systemctl: unconditional success. This is what makes the failure below
  // GENUINE rather than injected — the snapshot's SSH step "succeeds" exactly
  // like a real host would report, and the failure comes entirely from the
  // agent's result file not existing on this machine, the same way it
  // wouldn't exist on a real freshly-provisioned server whose agent hasn't
  // run yet.
  makeStub('systemctl', 'exit 0');
  // curl: swallow Caddy's admin API POST (no real Caddy running here) — same
  // stand-in deploy-pipeline.e2e.test.ts uses.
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

  // No FD_UNIT_HELPER/FD_USER_HELPER/FD_BUILD_HELPER set on purpose: a
  // static-kind deploy creates no systemd unit, and build isolation degrades
  // to "unavailable, build as the panel user" (buildIsolationAvailable's own
  // `test -x` on the default, nonexistent helper path) — exactly the fallback
  // path harden-host.sh predates, already exercised elsewhere. Nothing here
  // needs a build user.

  savedPath = process.env.PATH!;
  process.env.PATH = `${stubDir}:${savedPath}`;

  originRepo = join(base, 'origin');
  mkdirSync(originRepo);
  git(originRepo, 'init', '-b', 'main');
  git(originRepo, 'config', 'user.email', 'test@test');
  git(originRepo, 'config', 'user.name', 'test');
  writeFileSync(
    join(originRepo, 'frostdeploy.json'),
    JSON.stringify({
      kind: 'static',
      build: {
        command: 'mkdir -p dist && echo hi > dist/index.html',
        output: 'dist',
        install: 'none',
      },
    }),
  );
  git(originRepo, 'add', '-A');
  git(originRepo, 'commit', '-m', 'init');
});

afterAll(() => {
  process.env.PATH = savedPath;
  rmSync(base, { recursive: true, force: true });
});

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
  events: Array<{ type: string; message?: string; error?: string }>;
  projectId: string;
  baseDir: string;
}

function setup(name: string, configureBackup: boolean): TestCtx {
  const db = createDb();
  const events: TestCtx['events'] = [];
  const baseDir = join(base, 'apps', name);
  const serverId = `srv-${name}`;
  const projectId = `p-${name}`;

  db.insert(servers)
    .values({ id: serverId, name: serverId, host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  if (configureBackup) {
    setEncryptedSetting(db, repoPasswordSettingKey(serverId), 'repo-password');
  }
  db.insert(projects)
    .values({
      id: projectId,
      name,
      serverId,
      repoUrl: 'https://github.com/test/repo',
      kind: 'static',
      baseDir,
      serviceName: `fd-${name}`,
    })
    .run();

  mkdirSync(baseDir, { recursive: true });
  execFileSync('git', ['clone', originRepo, join(baseDir, 'src')], { encoding: 'utf8' });

  const deps: PipelineDeps = {
    db,
    resolvePrivateKey: async () => {
      throw new Error('not used for local');
    },
    getEnvVars: () => [],
    getRepoCredentials: async () => undefined,
    onEvent: (_pid, e) => events.push(e as never),
  };

  return { db, deps, events, projectId, baseDir };
}

async function deploy(ctx: TestCtx, sha: string): Promise<string> {
  const { deploymentId } = enqueueDeploy(ctx.db, {
    projectId: ctx.projectId,
    serverId: ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get()!.serverId,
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
  return deploymentId;
}

function deployLog(ctx: TestCtx, deploymentId: string): string {
  return ctx.db
    .select()
    .from(deploymentLogs)
    .where(eq(deploymentLogs.deploymentId, deploymentId))
    .all()
    .map((r) => r.chunk)
    .join('\n');
}

describe('predeploy snapshot, wired into the real deploy pipeline', () => {
  let sha: string;

  beforeEach(() => {
    sha = git(originRepo, 'rev-parse', 'HEAD');
  });

  it('is a transparent no-op for a project whose server has no backup configured', async () => {
    const ctx = setup(`nobackup-${Date.now()}`, false);
    const deploymentId = await deploy(ctx, sha);

    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('success');
    expect(ctx.db.select().from(jobs).where(eq(jobs.type, 'backup')).all()).toHaveLength(0);
    expect(ctx.db.select().from(backupRuns).all()).toHaveLength(0);
    expect(deployLog(ctx, deploymentId)).not.toContain('Predeploy snapshot');
  });

  it('a genuinely failing predeploy snapshot (no agent result file on disk) does not block the deploy', async () => {
    const ctx = setup(`backup-fail-${Date.now()}`, true);
    const deploymentId = await deploy(ctx, sha);

    // The deploy reached the end and succeeded despite the snapshot failing.
    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('success');

    // The failure was real and recorded, not swallowed silently.
    const backupJobs = ctx.db.select().from(jobs).where(eq(jobs.type, 'backup')).all();
    expect(backupJobs).toHaveLength(1);
    expect(backupJobs[0]!.status).toBe('failed');

    const runs = ctx.db.select().from(backupRuns).all();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.ok).toBe(false);
    expect(runs[0]!.predeploy).toBe(true);

    expect(deployLog(ctx, deploymentId)).toContain('Predeploy snapshot');
    expect(deployLog(ctx, deploymentId)).toMatch(/Predeploy snapshot failed/);

    // And the deploy actually did its job: the site was built and activated.
    expect(ctx.events.some((e) => e.type === 'complete')).toBe(true);
  });
});
