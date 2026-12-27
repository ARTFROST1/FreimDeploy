/**
 * E2E for the GUEST deploy path (doc/V2-PLAN.md §13.3). Real git repo + real
 * control-plane build; only the network boundary (rsync-over-ssh into the
 * foreign docroot) is PATH-stubbed with a local `rsync` that copies into a
 * temp "docroot" so we can assert the site was actually published — without a
 * real SSH connection.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

// Real-fs e2e like deploy-pipeline.e2e.test.ts / deploy-multiservice.e2e.test.ts,
// which carry explicit budgets for exactly this reason. These pass standalone
// (slowest ~4s) but blow vitest's default 5s under full-suite parallel load as
// the suite grows — same per-file budget as the sibling harnesses.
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
  existsSync,
  readFileSync,
  chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, projects, deployments, deploymentLogs, sshKeys } from '@fd/db';
import type { DbClient } from '@fd/db';
import { handleDeployJob, type PipelineDeps } from '../deploy-pipeline.js';
import { validateDocroot } from '../guest-pipeline.js';
import { setProjectEnvVars } from '../../services/project-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

let base: string;
let stubDir: string;
let originRepo: string;
let buildRoot: string;
let sha: string;
let savedPath: string;
let savedBuildDir: string | undefined;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/**
 * Commit a frostdeploy.json onto the shared origin repo and return the new
 * SHA, so a test can deploy that exact commit via `setup({ sha })` without
 * disturbing the base fixture (plain package.json) other tests rely on.
 */
function commitFrostdeployJson(config: unknown): string {
  writeFileSync(join(originRepo, 'frostdeploy.json'), JSON.stringify(config, null, 2));
  git(originRepo, 'add', '-A');
  git(originRepo, 'commit', '-m', 'add frostdeploy.json');
  return git(originRepo, 'rev-parse', 'HEAD');
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'fd-guest-e2e-'));
  stubDir = join(base, 'bin');
  buildRoot = join(base, 'builds');
  mkdirSync(stubDir, { recursive: true });

  // Stub rsync: emulate the push by copying the local source dir into the
  // local docroot, ignoring the ssh transport (-e) and the user@host: prefix.
  const rsync = join(stubDir, 'rsync');
  writeFileSync(
    rsync,
    `#!/bin/bash
args=("$@"); n=\${#args[@]}
dest="\${args[$((n-1))]}"; src="\${args[$((n-2))]}"
localdest="\${dest#*:}"
mkdir -p "$localdest"
cp -a "$src". "$localdest"/ 2>/dev/null || true
exit 0
`,
  );
  chmodSync(rsync, 0o755);

  savedPath = process.env.PATH!;
  process.env.PATH = `${stubDir}:${savedPath}`;
  savedBuildDir = process.env.FD_GUEST_BUILD_DIR;
  process.env.FD_GUEST_BUILD_DIR = buildRoot;

  originRepo = join(base, 'origin');
  mkdirSync(originRepo);
  git(originRepo, 'init', '-b', 'main');
  git(originRepo, 'config', 'user.email', 'test@test');
  git(originRepo, 'config', 'user.name', 'test');
  writeFileSync(join(originRepo, 'package.json'), JSON.stringify({ name: 'site', private: true }));
  git(originRepo, 'add', '-A');
  git(originRepo, 'commit', '-m', 'init');
  sha = git(originRepo, 'rev-parse', 'HEAD');
});

afterAll(() => {
  process.env.PATH = savedPath;
  if (savedBuildDir === undefined) delete process.env.FD_GUEST_BUILD_DIR;
  else process.env.FD_GUEST_BUILD_DIR = savedBuildDir;
  rmSync(base, { recursive: true, force: true });
});

function createDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function setup(opts: {
  kind: 'static' | 'node';
  deployTarget: string | null;
  name: string;
  preseed?: boolean;
  /** Commit to deploy; defaults to the shared base commit (plain package.json). */
  sha?: string;
}) {
  const db = createDb();
  const events: Array<{ type: string; message?: string; error?: string }> = [];
  const projectId = `p-${opts.name}`;
  const deploymentId = `d-${opts.name}`;
  const shaToUse = opts.sha ?? sha;

  db.insert(sshKeys)
    .values({
      id: 'key1',
      name: 'guest-key',
      encryptedPrivateKey: 'x',
      publicKey: 'ssh-ed25519 AAAA',
    })
    .run();
  db.insert(servers)
    .values({
      id: 'guest1',
      name: 'fastpanel-box',
      host: '5.188.26.236',
      sshUser: 'dikvi.ru',
      sshKeyId: 'key1',
      sshHostPublicKey: `ssh-ed25519 ${'A'.repeat(68)}`,
      sshHostFingerprint: `SHA256:${'a'.repeat(43)}`,
      isLocal: false,
      profile: 'guest',
      status: 'online',
    })
    .run();
  db.insert(projects)
    .values({
      id: projectId,
      name: opts.name,
      serverId: 'guest1',
      repoUrl: 'https://github.com/test/repo', // passes URL validation; fetch is from the pre-seeded local origin
      kind: opts.kind,
      deployTarget: opts.deployTarget,
      buildCmd: 'mkdir -p dist && echo "<h1>hi</h1>" > dist/index.html',
      startCmd: opts.kind === 'node' ? 'node server.mjs' : null,
      outputDir: 'dist',
      baseDir: `/srv/frostdeploy/${opts.name}`,
      serviceName: `fd-${opts.name}`,
      status: 'created',
    })
    .run();
  db.insert(deployments)
    .values({
      id: deploymentId,
      projectId,
      commitSha: shaToUse,
      status: 'queued',
      triggeredBy: 'manual',
    })
    .run();

  // Pre-seed the control-plane workspace as a clone of the local origin, so
  // ensureSource just fetches (mirrors the owner-pipeline e2e technique).
  if (opts.preseed) {
    const srcDir = join(buildRoot, projectId, 'src');
    mkdirSync(join(buildRoot, projectId), { recursive: true });
    execFileSync('git', ['clone', originRepo, srcDir]);
  }

  const deps: PipelineDeps = {
    db,
    resolvePrivateKey: async () => 'dummy-key',
    getEnvVars: () => [],
    getRepoCredentials: async () => undefined,
    onEvent: (_p, e) => events.push(e as { type: string }),
  };
  const job = {
    id: `j-${opts.name}`,
    type: 'deploy',
    projectId,
    payload: JSON.stringify({ deploymentId, sha: shaToUse, force: true }),
  } as never;

  return { db, deps, events, projectId, deploymentId, job };
}

describe('validateDocroot', () => {
  it('accepts a normal per-domain docroot', () => {
    expect(() => validateDocroot('/var/www/dikvi.ru/data/www')).not.toThrow();
  });
  it('rejects relative paths', () => {
    expect(() => validateDocroot('var/www/x')).toThrow(/absolute/);
  });
  it('rejects traversal', () => {
    expect(() => validateDocroot('/var/www/../..')).toThrow(/\.\./);
  });
  it.each([
    '/var/www/$(reboot)',
    '/var/www/a;rm -rf /',
    '/var/www/`id`',
    '/var/www/site name',
    '/var/www/a|b',
  ])('rejects shell metacharacters: %s', (p) => {
    expect(() => validateDocroot(p)).toThrow(/unsafe characters/);
  });
  it.each(['/etc', '/etc/nginx', '/usr/share/x', '/root/x', '/boot'])(
    'refuses system path %s',
    (p) => {
      expect(() => validateDocroot(p)).toThrow(/system path/);
    },
  );
});

describe('guest deploy — dispatch + validation', () => {
  it('fails clearly when a guest project has no docroot', async () => {
    const ctx = setup({ kind: 'static', deployTarget: null, name: 'nodocroot' });
    await expect(handleDeployJob(ctx.deps, ctx.job)).rejects.toThrow(/docroot/i);
    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, ctx.deploymentId)).get();
    expect(dep?.status).toBe('failed');
  });

  it('refuses a dynamic (node) site on a guest server', async () => {
    const ctx = setup({
      kind: 'node',
      deployTarget: join(base, 'docroot-node'),
      name: 'nodekind',
      preseed: true,
    });
    await expect(handleDeployJob(ctx.deps, ctx.job)).rejects.toThrow(/static sites only/i);
  });
});

describe('guest deploy — multiservice guard (spec §6.5)', () => {
  const GUARD_MESSAGE =
    'Guest servers support a single static service only (multiservice requires an owner server)';

  it('fails with the guard message when services[] contains a process service', async () => {
    const svcSha = commitFrostdeployJson({
      services: [{ name: 'api', runtime: 'node', run: { command: 'node server.mjs' } }],
    });
    const ctx = setup({
      kind: 'static',
      deployTarget: join(base, 'docroot-guest-node-svc'),
      name: 'guestnodesvc',
      preseed: true,
      sha: svcSha,
    });

    await expect(handleDeployJob(ctx.deps, ctx.job)).rejects.toThrow(GUARD_MESSAGE);

    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, ctx.deploymentId)).get();
    expect(dep?.status).toBe('failed');
    expect(dep?.error).toBe(GUARD_MESSAGE);
  });

  it('fails with the guard message when services[] contains more than one static service', async () => {
    const svcSha = commitFrostdeployJson({
      services: [
        { name: 'web', runtime: 'static', build: { output: 'dist' } },
        { name: 'web2', runtime: 'static', build: { output: 'dist' } },
      ],
    });
    const ctx = setup({
      kind: 'static',
      deployTarget: join(base, 'docroot-guest-2static'),
      name: 'guest2static',
      preseed: true,
      sha: svcSha,
    });

    await expect(handleDeployJob(ctx.deps, ctx.job)).rejects.toThrow(GUARD_MESSAGE);

    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, ctx.deploymentId)).get();
    expect(dep?.status).toBe('failed');
    expect(dep?.error).toBe(GUARD_MESSAGE);
  });

  it('succeeds as static, using that entry build/output rules, when services[] has exactly one static service', async () => {
    const svcSha = commitFrostdeployJson({
      services: [
        {
          name: 'web',
          runtime: 'static',
          build: {
            command: 'mkdir -p out && echo "<h1>svc</h1>" > out/index.html',
            output: 'out',
          },
        },
      ],
    });
    const docroot = join(base, 'docroot-guest-onestatic');
    const ctx = setup({
      kind: 'static',
      deployTarget: docroot,
      name: 'guestonestatic',
      preseed: true,
      sha: svcSha,
    });

    await handleDeployJob(ctx.deps, ctx.job);

    expect(existsSync(join(docroot, 'index.html'))).toBe(true);
    expect(readFileSync(join(docroot, 'index.html'), 'utf8')).toContain('<h1>svc</h1>');
    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, ctx.deploymentId)).get();
    expect(dep?.status).toBe('success');
  });
});

describe('guest deploy — happy path', () => {
  it('builds on the control plane and publishes files into the foreign docroot', async () => {
    const docroot = join(base, 'docroot-static');
    const ctx = setup({ kind: 'static', deployTarget: docroot, name: 'happy', preseed: true });

    await handleDeployJob(ctx.deps, ctx.job);

    // File landed in the docroot via the (stubbed) rsync push
    expect(existsSync(join(docroot, 'index.html'))).toBe(true);
    expect(readFileSync(join(docroot, 'index.html'), 'utf8')).toContain('<h1>hi</h1>');

    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, ctx.deploymentId)).get();
    expect(dep?.status).toBe('success');
    const project = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(project?.currentSha).toBe(sha);
    expect(project?.status).toBe('active');
    // Guest deploys never touch Caddy/systemd — no unit/port was created
    expect(project?.port).toBeNull();
    expect(ctx.events.some((e) => e.type === 'complete')).toBe(true);
  });

  it('shreds the decrypted .env from the control-plane workspace (T2.6)', async () => {
    const docroot = join(base, 'docroot-secret');
    const ctx = setup({ kind: 'static', deployTarget: docroot, name: 'secretenv', preseed: true });
    ctx.deps.getEnvVars = () => [{ key: 'API_TOKEN', value: 'super-secret' }];

    await handleDeployJob(ctx.deps, ctx.job);

    // The build wrote <workspace>/src/.env with plaintext secrets; it must be
    // gone once the deploy finishes.
    const envPath = join(buildRoot, ctx.projectId, 'src', '.env');
    expect(existsSync(envPath)).toBe(false);
  });

  it('shreds the .env even when the build fails', async () => {
    const docroot = join(base, 'docroot-failenv');
    const ctx = setup({ kind: 'static', deployTarget: docroot, name: 'failenv', preseed: true });
    ctx.deps.getEnvVars = () => [{ key: 'API_TOKEN', value: 'super-secret' }];
    // Force the build to fail AFTER the .env is written.
    ctx.db
      .update(projects)
      .set({ buildCmd: 'echo writing && exit 3' })
      .where(eq(projects.id, ctx.projectId))
      .run();

    await expect(handleDeployJob(ctx.deps, ctx.job)).rejects.toThrow();
    const envPath = join(buildRoot, ctx.projectId, 'src', '.env');
    expect(existsSync(envPath)).toBe(false);
  });
});

// Task П3 follow-up (ROADMAP §4.1): the guest pipeline's own fetch step
// (guest-pipeline.ts) awaits `deps.getRepoCredentials(project.repoUrl)` too —
// same wiring point as the owner pipeline, verified independently in
// deploy-pipeline.e2e.test.ts's "repo credentials wiring" block.
describe('guest deploy — repo credentials wiring (task П3 follow-up)', () => {
  it('awaits getRepoCredentials(project.repoUrl) and completes normally with the resolved token', async () => {
    const docroot = join(base, 'docroot-creds-app');
    const ctx = setup({ kind: 'static', deployTarget: docroot, name: 'credsapp', preseed: true });
    const calls: string[] = [];
    ctx.deps.getRepoCredentials = async (repoUrl: string) => {
      calls.push(repoUrl);
      return 'ghs_stub_installation_token';
    };

    await handleDeployJob(ctx.deps, ctx.job);

    expect(calls).toEqual(['https://github.com/test/repo']);
    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, ctx.deploymentId)).get();
    expect(dep?.status).toBe('success');
  });

  it('a getRepoCredentials that resolves undefined still deploys, same as before', async () => {
    const docroot = join(base, 'docroot-creds-none');
    const ctx = setup({ kind: 'static', deployTarget: docroot, name: 'credsnone', preseed: true });
    ctx.deps.getRepoCredentials = async () => undefined;

    await handleDeployJob(ctx.deps, ctx.job);

    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, ctx.deploymentId)).get();
    expect(dep?.status).toBe('success');
  });
});

function deployLog(db: DbClient, deploymentId: string): string {
  return db
    .select()
    .from(deploymentLogs)
    .where(eq(deploymentLogs.deploymentId, deploymentId))
    .all()
    .map((r) => r.chunk)
    .join('\n');
}

/**
 * Queue a fresh deployment row (mirroring what the API/worker does before a
 * job is claimed) and run it straight through `handleDeployJob`, so a test
 * can chain several deploys of the same project without re-running `setup`.
 */
function redeploy(
  ctx: ReturnType<typeof setup>,
  opts: { id: string; sha: string; force?: boolean },
) {
  ctx.db
    .insert(deployments)
    .values({
      id: opts.id,
      projectId: ctx.projectId,
      commitSha: opts.sha,
      status: 'queued',
      triggeredBy: 'manual',
    })
    .run();
  const job = {
    id: `j-${opts.id}`,
    type: 'deploy',
    projectId: ctx.projectId,
    payload: JSON.stringify({ deploymentId: opts.id, sha: opts.sha, force: opts.force ?? false }),
  } as never;
  return handleDeployJob(ctx.deps, job);
}

/**
 * The guest same-SHA skip guard (guest-pipeline.ts) must not launder the
 * env-stale banner (env-stale.ts / F-51 review finding): a skip that mints a
 * fake success row without ever re-reading env vars would make the banner
 * clear while the site keeps serving the old values. This mirrors the
 * equivalent owner-pipeline coverage in deploy-pipeline.e2e.test.ts.
 */
describe('guest deploy — env-stale skip guard', () => {
  it('skips a same-SHA redeploy with no env change, but rebuilds once env vars change', async () => {
    const docroot = join(base, 'docroot-envskip');
    const ctx = setup({ kind: 'static', deployTarget: docroot, name: 'envskip', preseed: true });

    // Initial deploy: establishes currentSha and a successful build to diff against.
    await handleDeployJob(ctx.deps, ctx.job);
    const afterFirst = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(afterFirst?.currentSha).toBe(sha);
    expect(afterFirst?.status).toBe('active');

    // Control: same SHA, no env change (env_updated_at still NULL) — the
    // classic build-skip still applies, unforced.
    ctx.events.length = 0;
    const controlId = `${ctx.deploymentId}-control`;
    await redeploy(ctx, { id: controlId, sha });
    expect(ctx.events.some((e) => e.message?.includes('skipping build'))).toBe(true);
    expect(
      ctx.db.select().from(deployments).where(eq(deployments.id, controlId)).get()?.status,
    ).toBe('success');

    // Owner edits env vars through the real service — bumps projects.env_updated_at.
    setProjectEnvVars(ctx.db, ctx.projectId, [
      { key: 'PUBLIC_X', value: 'changed-after-deploy', isSecret: false },
    ]);

    // Same SHA again, still not forced — must NOT be laundered into a skip.
    ctx.events.length = 0;
    const rebuiltId = `${ctx.deploymentId}-rebuilt`;
    await redeploy(ctx, { id: rebuiltId, sha });
    expect(ctx.events.some((e) => e.message?.includes('skipping build'))).toBe(false);
    expect(ctx.events.some((e) => e.type === 'complete')).toBe(true);
    expect(deployLog(ctx.db, rebuiltId)).toContain(
      'Env variables changed since the last deploy — rebuilding same SHA',
    );
    const rebuiltDep = ctx.db.select().from(deployments).where(eq(deployments.id, rebuiltId)).get();
    expect(rebuiltDep?.status).toBe('success');
    expect(rebuiltDep?.durationMs).not.toBe(0);
  });
});
