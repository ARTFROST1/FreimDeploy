import { Hono } from 'hono';
import type { DbClient } from '@fd/db';
import { getProject } from '../services/project-service.js';
import { resolveLatestCommit, getDeploymentsByProject } from '../services/deploy-service.js';
import { enqueueDeploy } from '../queue/job-queue.js';
import { portalAuthMiddleware } from '../middleware/portal-auth.js';
import { GitHubAuthError } from '../services/git-service.js';
import type { WorkerRuntime } from '../queue/worker-bootstrap.js';

type Env = { Variables: { db: DbClient } };

export function createPortalRouter(runtime: WorkerRuntime) {
  const app = new Hono<Env>();

  // Fail-closed: the auth middleware covers the WHOLE sub-router, not just the
  // routes that exist today. `isPublicPath` in middleware/auth.ts exempts all of
  // /api/portal/*, so a future portal route added without its own guard would
  // otherwise be born unauthenticated (AUDIT Zone A/B INFO).
  app.use('*', portalAuthMiddleware);

  // POST /projects/:id/redeploy — always redeploys the latest commit on the
  // project's configured branch. No sha/force options: the portal only ever
  // wants "rebuild with whatever I just published".
  app.post('/projects/:id/redeploy', async (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    const project = getProject(db, projectId);
    if (!project) {
      return c.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } },
        404,
      );
    }

    try {
      const latest = await resolveLatestCommit(db, project);
      const result = enqueueDeploy(db, {
        projectId: project.id,
        serverId: project.serverId,
        sha: latest.sha,
        commitMsg: latest.message,
        triggeredBy: 'portal',
        force: false,
      });
      runtime.controller.wake();
      return c.json({ success: true, data: result });
    } catch (err) {
      // F-11: GitHub refusing the panel's credentials is an UPSTREAM failure,
      // not a bad request from the CMS client — reported as a 400 carrying the
      // raw English text from GitHub, it reached the portal as an unexplained
      // failure. The message stays deliberately vague about WHERE the panel
      // keeps its credentials: a portal client is a lower-trust principal than
      // the owner (same reasoning as the status DTO below).
      if (err instanceof GitHubAuthError) {
        return c.json(
          {
            success: false,
            error: {
              code: 'GITHUB_AUTH',
              message:
                'GitHub отклонил доступ платформы к репозиторию сайта. Сообщите об этом владельцу платформы.',
            },
          },
          502,
        );
      }
      const message = err instanceof Error ? err.message : 'Failed to enqueue deploy';
      return c.json({ success: false, error: { code: 'BAD_REQUEST', message } }, 400);
    }
  });

  // GET /projects/:id/status — the single latest deployment record.
  //
  // Explicit DTO, never the raw row: `deployments.error` holds the failing
  // command line plus 20 lines of build stderr (absolute paths, systemd unit
  // names, package-manager invocations). A CMS client is a lower-trust
  // principal than the operator and should only learn "building / ok / failed"
  // (AUDIT Zone B LOW + C-4).
  app.get('/projects/:id/status', (c) => {
    const db = c.get('db');
    const projectId = c.req.param('id');
    const { items } = getDeploymentsByProject(db, projectId, 1, 1);
    const row = items[0];
    if (!row) return c.json({ success: true, data: null });
    return c.json({
      success: true,
      data: {
        id: row.id,
        status: row.status,
        commitSha: row.commitSha,
        commitMsg: row.commitMsg,
        triggeredBy: row.triggeredBy,
        createdAt: row.createdAt,
        finishedAt: row.finishedAt ?? null,
        durationMs: row.durationMs ?? null,
        // Boolean-ish: the fact of failure, never the internals.
        error: row.error ? 'Сборка не удалась' : null,
      },
    });
  });

  return app;
}
