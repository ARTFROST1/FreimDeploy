import { eq } from 'drizzle-orm';
import { deployments, projects } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Job, DeployJobPayload } from '@fd/shared';
import type { SSEEvent } from '../lib/sse.js';
import { handleDeployJob, type PipelineDeps } from '../pipeline/deploy-pipeline.js';
import { makePrivateKeyResolver } from '../services/ssh-key-service.js';
import { getDecryptedEnvVars } from '../services/project-service.js';
import { GithubAppCredentialProvider } from '../services/repo-credentials.js';
import { runBackupJob } from '../services/backup-orchestrator.js';
import { runCleanupJob } from '../services/backup-scheduler.js';
import { runRestoreJob } from '../services/backup-restore.js';
import { sendDeployNotification } from '../services/notify-service.js';
import { startWorker, type WorkerController } from './job-queue.js';

/**
 * Live SSE fan-out per project. The DB (deployment_logs) is the durable
 * record; this bus only carries events to currently-connected clients.
 */
export interface DeployEventBus {
  subscribe(projectId: string, listener: (e: SSEEvent) => void): () => void;
  emit(projectId: string, e: SSEEvent): void;
}

export function createEventBus(): DeployEventBus {
  const listeners = new Map<string, Set<(e: SSEEvent) => void>>();
  return {
    subscribe(projectId, listener) {
      let set = listeners.get(projectId);
      if (!set) {
        set = new Set();
        listeners.set(projectId, set);
      }
      set.add(listener);
      return () => {
        set!.delete(listener);
        if (set!.size === 0) listeners.delete(projectId);
      };
    },
    emit(projectId, e) {
      for (const l of listeners.get(projectId) ?? []) {
        try {
          l(e);
        } catch {
          /* listener errors must not break the pipeline */
        }
      }
    },
  };
}

export interface WorkerRuntime {
  controller: WorkerController;
  bus: DeployEventBus;
  deps: PipelineDeps;
}

/**
 * Task П7 (docs/map/pipeline.md — notification call sites): reads back
 * whatever terminal `deployments.status` (success/failed/cancelled) is
 * ALREADY on the row for `deploymentId` and, if it's terminal, hands it to
 * `sendDeployNotification`. Shared by the two places a deployment can reach
 * a terminal status without either of them importing notify-service logic
 * of its own:
 *
 *  - `notifyDeployOutcome` below — the normal path, `handleDeployJob`
 *    finishing (success/cancel return or thrown error) in THIS process.
 *  - `job-queue.ts`'s `sweepExpiredJobs` — the OTHER path (review finding,
 *    task П7): a deploy job whose lease expired belonged to a dead worker
 *    (the control plane crashed or restarted mid-deploy) and never runs
 *    `handleDeployJob` in this process at all, so `notifyDeployOutcome`
 *    never fires for it. `sweepExpiredJobs` marks the row `failed` itself
 *    and invokes an injected `onExpiredDeploy` callback (wired below in
 *    `initWorker`) that resolves to this same function — job-queue.ts stays
 *    queue infrastructure with no service-layer imports of its own (it only
 *    ever imports drizzle-orm/@fd/db/@fd/shared), so the callback is the
 *    seam rather than a direct import.
 *
 * Never throws: a DB read failure here must not turn an otherwise-successful
 * (or cleanly failed) deploy job — or the sweep that reclaimed it — into a
 * queue-level error.
 */
async function notifyDeploymentRow(
  db: DbClient,
  deploymentId: string,
  projectId: string | null,
): Promise<void> {
  try {
    const deployment = db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    if (!deployment) return;
    // Not a terminal status — the caller's own write raced something else,
    // or (for notifyDeployOutcome) handleDeployJob threw before ever
    // reaching a status write (e.g. "Project not found"). Nothing to notify.
    if (
      deployment.status === 'queued' ||
      deployment.status === 'building' ||
      deployment.status === 'deploying'
    ) {
      return;
    }
    const project = projectId
      ? db.select().from(projects).where(eq(projects.id, projectId)).get()
      : undefined;
    await sendDeployNotification(db, {
      projectName: project?.name ?? projectId ?? deploymentId,
      status: deployment.status,
      durationMs: deployment.durationMs ?? 0,
      commitSha: deployment.commitSha,
      error: deployment.error ?? undefined,
    });
  } catch (err) {
    console.error(
      `[notify] failed to read deploy outcome for notification: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Fires exactly once per deploy job, AFTER `handleDeployJob` has already
 * written the deployment's terminal status to the DB — never from inside
 * deploy-pipeline.ts itself. That is deliberate, not just convenient: the
 * pipeline's legacy and multi branches must stay byte-identical in their
 * step/log output (pipeline.md invariant 7, guarded by
 * legacy-compat.e2e.test.ts), and a side channel that reads the row back
 * AFTER the fact — entirely outside `deployment_logs` and the SSE step
 * stream — cannot touch either branch's content. Reading the row rather than
 * inspecting `handleDeployJob`'s return/throw also means this one hook
 * covers all three terminal outcomes uniformly: a normal return (success, or
 * the same-SHA build-skip, both `status: 'success'`), an early return on
 * cancellation (`status: 'cancelled'`), and a thrown error (`status:
 * 'failed'`) — without having to duplicate that branching here.
 *
 * Wired only onto the `deploy` job handler below, so it naturally never
 * fires for `backup`/`cleanup`/`restore` jobs. It DOES fire for the (retired,
 * do-not-extend — see guest-pipeline.ts) guest deploy branch too, since
 * `handleDeployJob` dispatches to it internally and this hook sits outside
 * that dispatch entirely; that is a harmless side effect of hooking at the
 * job-handler boundary; not a deliberate extension of guest mode.
 */
export async function notifyDeployOutcome(db: DbClient, job: Job): Promise<void> {
  let payload: DeployJobPayload;
  try {
    payload = JSON.parse(job.payload) as DeployJobPayload;
  } catch (err) {
    console.error(
      `[notify] failed to read deploy outcome for notification: ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }
  await notifyDeploymentRow(db, payload.deploymentId, job.projectId);
}

export function initWorker(db: DbClient): WorkerRuntime {
  const bus = createEventBus();
  // GithubAppCredentialProvider already carries the full precedence and
  // fail-safety (installation token when the App is configured/installed
  // and the repo is in its access list; the stored PAT otherwise, including
  // on any App-side error) — see repo-credentials.ts. This is the one real
  // wiring point of task П3's GitHub App feature into the live deploy
  // pipeline (ROADMAP §4.1): `getRepoCredentials` returns just the token
  // string `ensureSource`/`withGitCredentials` (git.ts, unchanged) expects.
  const repoCredentials = new GithubAppCredentialProvider(db);
  const deps: PipelineDeps = {
    db,
    resolvePrivateKey: makePrivateKeyResolver(db),
    getEnvVars: (projectId, serviceId) => getDecryptedEnvVars(db, projectId, serviceId),
    getRepoCredentials: async (repoUrl) => {
      const creds = await repoCredentials.resolveRepoCredentials(repoUrl);
      return creds?.password;
    },
    onEvent: (projectId, e) => bus.emit(projectId, e),
  };

  const controller = startWorker(
    db,
    {
      // .finally (not .then/.catch) so the notification hook runs on ALL
      // THREE terminal outcomes — success return, cancelled return, thrown
      // error — while leaving the original resolution/rejection untouched
      // for startWorker's own completeJob bookkeeping (see
      // notifyDeployOutcome's doc comment for why this lives here and not
      // inside the pipeline).
      deploy: (job) => handleDeployJob(deps, job).finally(() => notifyDeployOutcome(db, job)),
      // Both handlers only need the `db` + `resolvePrivateKey` slice of `deps`
      // (BackupJobDeps/CleanupJobDeps) — passing the whole PipelineDeps object
      // is fine, TypeScript's structural typing allows the extra unused fields.
      backup: (job) => runBackupJob(deps, job),
      cleanup: (job) => runCleanupJob(deps, job),
      restore: (job) => runRestoreJob(deps, job),
    },
    {
      // The sweep's own notification path (docs/map/pipeline.md invariant
      // 14) — `notifyDeploymentRow` reads the row `sweepExpiredJobs` just
      // marked `failed` and notifies exactly like the normal path would
      // have, had `handleDeployJob` run in this process at all. Fired
      // fire-and-forget (not awaited) by `sweepExpiredJobs` itself, same as
      // the rest of the notify chain — never throws, never blocks the sweep.
      onExpiredDeploy: (deploymentId, projectId) => {
        void notifyDeploymentRow(db, deploymentId, projectId);
      },
    },
  );

  return { controller, bus, deps };
}
