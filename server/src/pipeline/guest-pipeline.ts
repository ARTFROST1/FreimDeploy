/**
 * ⛔ RETIRED (owner decision 2026-08-13): guest mode will never be used.
 * The module is kept only so existing guest rows keep working — do NOT
 * extend it and do NOT adapt new features to it. Candidate for full removal.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { projects, servers, deployments } from '@fd/db';
import type { DeployJobPayload, Job } from '@fd/shared';
import { parseFrostdeployConfig, resolveServices, toNodeInstallPreference } from '@fd/shared';
import { getLocalExecutor, getSshTarget, rsyncPush } from '../lib/executor/index.js';
import { redactSecrets, redactValues } from '../lib/executor/spawn.js';
import type { SSEEvent } from '../lib/sse.js';
import type { PipelineDeps } from './deploy-pipeline.js';
import { appendDeployLog } from './deploy-logs.js';
import { ensureSource, checkoutSha, readRepoFile } from './git.js';
import { detectInstallPlan } from './package-manager.js';
import { validatePath } from './release.js';
import { renderEnvFile } from './env-file.js';
import { envChangedSinceLastSuccess } from '../services/env-stale.js';

const BUILD_TIMEOUT_MS = 600_000;

/**
 * Control-plane scratch root for guest builds (relocatable for ops/tests). The
 * foreign server often has no Node, so guest sites are built here and rsync'd
 * out. One workspace per project so incremental git fetches are reused.
 * @deprecated Guest mode retired 2026-08-13 — kept for existing guest rows only.
 */
export function guestBuildRoot(): string {
  return process.env.FD_GUEST_BUILD_DIR || join(homedir(), '.frostdeploy', 'guest-builds');
}

/** @deprecated Guest mode retired 2026-08-13 — kept for existing guest rows only. */
export function guestWorkspace(projectId: string): string {
  return join(guestBuildRoot(), projectId);
}

/** Docroots we refuse to write into — system paths are never a site's home. */
const FORBIDDEN_DOCROOT_PREFIX = [
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/boot',
  '/root',
  '/run',
];

/**
 * Validate the foreign docroot before we rsync into it. Must be an absolute
 * path, free of traversal, and not a system location. (The SSH user is also
 * unprivileged — layer 1 — so it couldn't write outside its own tree anyway.)
 * @deprecated Guest mode retired 2026-08-13 — kept for existing guest rows only.
 */
export function validateDocroot(target: string): void {
  if (!target || !target.startsWith('/')) {
    throw new Error(`Guest docroot must be an absolute path, got "${target}"`);
  }
  // Strict whitelist: no shell metacharacters, spaces, or anything that could
  // be re-interpreted on the remote side (defense in depth alongside rsync -s).
  if (!/^\/[A-Za-z0-9._\-/]+$/.test(target)) {
    throw new Error(`Guest docroot contains unsafe characters: "${target}"`);
  }
  if (target.includes('..')) {
    throw new Error(`Guest docroot must not contain ".." — got "${target}"`);
  }
  if (FORBIDDEN_DOCROOT_PREFIX.some((p) => target === p || target.startsWith(`${p}/`))) {
    throw new Error(`Refusing to deploy into a system path: "${target}"`);
  }
}

/**
 * GUEST deploy path (doc/V2-PLAN.md §13.3). Fundamentally different from the
 * owner pipeline: the site is built ON THE CONTROL PLANE (the foreign server
 * often has no Node — the real FASTPANEL box doesn't), then its static output
 * is rsync'd into the domain's docroot, which the hoster's own web server
 * already serves. We never install a unit, allocate a port, or touch Caddy /
 * the firewall / any system config on the guest.
 *
 * Only kind=static is supported here for now: guest/node needs the hoster's
 * process manager (e.g. FASTPANEL node-executor) and per-site coordination.
 * @deprecated Guest mode retired 2026-08-13 — kept for existing guest rows only.
 */
export async function handleGuestDeployJob(deps: PipelineDeps, job: Job): Promise<void> {
  const { db } = deps;
  const payload = JSON.parse(job.payload) as DeployJobPayload;
  if (!job.projectId) throw new Error('deploy job has no projectId');

  const project = db.select().from(projects).where(eq(projects.id, job.projectId)).get();
  if (!project) throw new Error(`Project ${job.projectId} not found`);
  const server = db.select().from(servers).where(eq(servers.id, project.serverId)).get();
  if (!server) throw new Error(`Server ${project.serverId} not found`);

  const start = Date.now();
  let seq = 0;
  const now = () => new Date().toISOString();
  const emit = (event: SSEEvent) => deps.onEvent(project.id, event);
  // Value-based masking, upgraded once this deploy's env vars are known.
  // The guest path puts EVERY decrypted project secret into the build process
  // environment (see `buildEnv` below), so a repo-controlled build command of
  // `env` or a framework that dumps config on error would stream them straight
  // into the log table and the browser. Token-shaped secrets are caught by
  // `redactSecrets` inside spawn/appendDeployLog; this catches the rest.
  let redact: (text: string) => string = redactSecrets;
  const onLog = (line: string) => {
    const safe = redact(line);
    appendDeployLog(db, payload.deploymentId, ++seq, safe);
    emit({ type: 'log', message: safe, timestamp: now() });
  };
  const step = async (name: string, label: string, fn: () => Promise<void>) => {
    const t = Date.now();
    emit({
      type: 'step',
      step: name as never,
      status: 'running',
      message: `${label}...`,
      timestamp: now(),
    });
    onLog(`==> ${label}`);
    await fn();
    emit({
      type: 'step',
      step: name as never,
      status: 'success',
      message: `${label} done in ${((Date.now() - t) / 1000).toFixed(1)}s`,
      timestamp: now(),
    });
  };
  const fail = (message: string) => {
    db.update(deployments)
      .set({ status: 'failed', error: message, durationMs: Date.now() - start, finishedAt: now() })
      .where(eq(deployments.id, payload.deploymentId))
      .run();
    db.update(projects)
      .set({ status: 'error', updatedAt: now() })
      .where(eq(projects.id, project.id))
      .run();
    emit({ type: 'error', error: message, timestamp: now() });
  };

  // Build-skip: same SHA, not forced — and only when the env vars have not
  // moved since the live build (see env-stale.ts). Otherwise this skip mints
  // a fake success row that becomes the winner of the env-stale freshness
  // query, clearing the "env changed" banner without ever applying the edit.
  if (project.currentSha === payload.sha && !payload.force) {
    if (envChangedSinceLastSuccess(db, project.id, project.envUpdatedAt)) {
      onLog('Env variables changed since the last deploy — rebuilding same SHA');
    } else {
      db.update(deployments)
        .set({ status: 'success', durationMs: 0, finishedAt: now() })
        .where(eq(deployments.id, payload.deploymentId))
        .run();
      emit({ type: 'complete', message: 'Already deployed — skipping build', timestamp: now() });
      return;
    }
  }

  db.update(deployments)
    .set({ status: 'building', startedAt: now() })
    .where(eq(deployments.id, payload.deploymentId))
    .run();
  db.update(projects)
    .set({ status: 'deploying', updatedAt: now() })
    .where(eq(projects.id, project.id))
    .run();
  emit({
    type: 'status',
    status: 'building',
    message: `Guest deploy on ${server.name}`,
    timestamp: now(),
  });

  // The build writes decrypted secrets into <appDir>/.env; track it here so the
  // finally can shred it even on early failure, never leaving plaintext at rest
  // (AUDIT T2.6).
  let envFilePath: string | null = null;

  try {
    if (!project.deployTarget) {
      throw new Error(
        'Guest project has no docroot (deployTarget). Set the folder the site should be published into on the server.',
      );
    }
    validateDocroot(project.deployTarget);

    const local = getLocalExecutor();
    const workspace = guestWorkspace(project.id);
    const srcDir = join(workspace, 'src');

    await step('fetch', 'Fetching source (control plane)', async () => {
      await local.exec('mkdir', ['-p', workspace]);
      await ensureSource(local, {
        repoUrl: project.repoUrl,
        srcDir,
        pat: await deps.getRepoCredentials(project.repoUrl),
        onLog,
      });
    });

    await step('checkout', `Checking out ${payload.sha.slice(0, 7)}`, async () => {
      await checkoutSha(local, srcDir, payload.sha);
    });

    const rawConfig = await readRepoFile(local, srcDir, 'frostdeploy.json');
    const fileConfig = rawConfig ? parseFrostdeployConfig(rawConfig) : null;
    if (fileConfig) onLog('Applied frostdeploy.json from repo');

    // Multiservice (spec §6.5): guest servers have no owner-mode infra (no
    // units, no per-service ports, no Caddy) to run more than one process or
    // coordinate multiple services, so services[] is only accepted here when
    // it names exactly one static entry — anything else is an explicit,
    // upfront failure rather than a silently-ignored services[] (before this
    // guard, resolveDeployConfig below never looked at file.services at all
    // and would quietly fall back to the project's legacy fields).
    if (fileConfig?.services) {
      const hasProcessService = fileConfig.services.some((svc) => svc.runtime !== 'static');
      if (fileConfig.services.length > 1 || hasProcessService) {
        throw new Error(
          'Guest servers support a single static service only (multiservice requires an owner server)',
        );
      }
    }

    // No dbServices (guest deploys never persist a `services` table row per
    // entry — dispatch is entirely file/project-driven), so this either
    // delegates straight through to resolveDeployConfig (no services[]) or
    // resolves the single validated static entry above using its own
    // build/output rules (dbRow-less multi branch).
    const resolvedProject = resolveServices(
      {
        name: project.name,
        defaults: {
          kind: project.kind,
          buildCmd: project.buildCmd,
          startCmd: project.startCmd,
          outputDir: project.outputDir,
          rootDir: project.rootDir,
          runtime: project.appRuntime,
          role: project.role,
        },
      },
      [],
      fileConfig,
    );
    // Always exactly one: legacy mode returns a single service, and the
    // guard above already rejects any file.services with != 1 entries.
    const resolved = resolvedProject.services[0];
    if (!resolved) throw new Error('resolveServices returned no service for guest deploy');

    if (resolved.kind !== 'static') {
      throw new Error(
        'Guest servers currently support static sites only. A dynamic (node) site needs the ' +
          "hoster's process manager (e.g. FASTPANEL Node app) — coordinate that separately.",
      );
    }

    const appDir = resolved.rootDir ? join(srcDir, resolved.rootDir) : srcDir;

    await step('build', 'Building on the control plane', async () => {
      const envVars = deps.getEnvVars(project.id, null);
      const fileEnv = Object.entries(resolved.fileEnv)
        .filter(([k]) => !envVars.some((v) => v.key === k))
        .map(([key, value]) => ({ key, value }));
      const allEnv = [...fileEnv, ...envVars];
      // Arm value-based log masking before anything is executed with these
      // values in scope. Only DB-backed vars are treated as secret; fileEnv
      // comes from the repo's own frostdeploy.json and is not.
      redact = redactValues(envVars.map((v) => v.value));
      // Write .env for build-time frameworks (Astro PUBLIC_*, Vite, dotenv)
      if (allEnv.length) {
        envFilePath = join(appDir, '.env');
        await local.writeFile(envFilePath, renderEnvFile(allEnv), { mode: 0o600 });
      }

      const buildEnv: Record<string, string> = { CI: 'true', NO_COLOR: '1' };
      for (const v of allEnv) buildEnv[v.key] = v.value;

      // Guest servers reject anything but kind='static' above — always the
      // node install detector, never python (narrow the widened union type).
      const plan = await detectInstallPlan(
        local,
        appDir,
        toNodeInstallPreference(resolved.install),
      );
      if (plan.installCmd) {
        onLog(`Package manager: ${plan.pm}`);
        await local.execShell(plan.installCmd, {
          cwd: appDir,
          timeout: BUILD_TIMEOUT_MS,
          onLog,
          env: buildEnv,
        });
      }
      if (resolved.buildCommand) {
        await local.execShell(
          `export PATH="$PWD/node_modules/.bin:$PATH"; ${resolved.buildCommand}`,
          {
            cwd: appDir,
            timeout: BUILD_TIMEOUT_MS,
            onLog,
            env: { ...buildEnv, NODE_ENV: 'production' },
          },
        );
      } else {
        onLog('No build step (build.command = null)');
      }
    });

    // Validate before it reaches a shell — build.output comes from the repo's
    // frostdeploy.json (AUDIT T0.3; owner path already does this).
    validatePath(resolved.outputDir, 'outputDir');
    const outputDir = join(appDir, resolved.outputDir);

    await step('verify', 'Verifying build output', async () => {
      const check = await local.execShell(
        `test -d '${outputDir}' && [ -n "$(ls -A '${outputDir}')" ]`,
        {
          allowNonZero: true,
        },
      );
      if (check.exitCode !== 0) {
        throw new Error(
          `Build output ${resolved.outputDir}/ is missing or empty — nothing to publish`,
        );
      }
    });

    await step('publish', `Publishing to ${project.deployTarget}`, async () => {
      const target = await getSshTarget(server, deps.resolvePrivateKey);
      onLog(`rsync → ${server.sshUser}@${server.host}:${project.deployTarget}`);
      await rsyncPush(target, outputDir, project.deployTarget!, {
        onLog,
        timeout: BUILD_TIMEOUT_MS,
      });
    });

    const durationMs = Date.now() - start;
    db.update(deployments)
      .set({ status: 'success', durationMs, finishedAt: now() })
      .where(eq(deployments.id, payload.deploymentId))
      .run();
    db.update(projects)
      .set({ currentSha: payload.sha, status: 'active', updatedAt: now() })
      .where(eq(projects.id, project.id))
      .run();
    emit({
      type: 'complete',
      message: `Guest deploy successful in ${(durationMs / 1000).toFixed(1)}s`,
      timestamp: now(),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    onLog(`ERROR: ${message}`);
    fail(message);
    throw err;
  } finally {
    // Never leave decrypted secrets at rest in the control-plane workspace,
    // whether the build succeeded or failed (AUDIT T2.6).
    if (envFilePath) {
      try {
        await rm(envFilePath, { force: true });
      } catch {
        /* best-effort shred */
      }
    }
  }
}
