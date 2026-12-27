import { api } from './client';
import type { Deployment, PaginatedResponse } from '@fd/shared';

/**
 * POST triggers a deploy; the response is an SSE stream (not JSON).
 * We only need to verify it started successfully — the bridge buffers events
 * and the client reconnects via GET /deploy/stream.
 *
 * Возвращает id запущенного деплоя из заголовка `X-Deployment-Id` (QA F-41).
 * В теле его не передать: тело — поток событий, и мы его не читаем. Заголовок
 * доступен сразу, и по нему панель открывает страницу ИМЕННО этого деплоя, а не
 * «последнего активного», кем бы он ни оказался к моменту перехода.
 *
 * `force` (env-redeploy Task 4) — `true` bypasses the same-SHA build-skip
 * (server/src/pipeline/deploy-pipeline.ts: `currentSha === sha && !force`
 * skips rebuilding entirely). Used by the «Пересобрать» control together with
 * `sha: project.currentSha` so a changed env var actually gets baked into a
 * fresh build of the commit that's already live, instead of the server
 * deciding "already deployed" and doing nothing.
 */
export async function triggerDeploy(
  projectId: string,
  opts?: { sha?: string; force?: boolean },
): Promise<string | null> {
  const res = await fetch(`/api/projects/${projectId}/deploy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({
      ...(opts?.sha ? { sha: opts.sha } : {}),
      ...(opts?.force ? { force: opts.force } : {}),
    }),
  });

  if (!res.ok) {
    const json = await res.json().catch(() => ({ error: { message: 'Deploy failed' } }));
    throw new Error(json.error?.message ?? `Deploy failed (${res.status})`);
  }

  // 200 = SSE stream started, don't consume the body — bridge buffers events
  return res.headers.get('X-Deployment-Id');
}

export function fetchDeployments(projectId: string, page = 1, perPage = 15) {
  return api.get<PaginatedResponse<Deployment>>(
    `/api/projects/${projectId}/deployments?page=${page}&perPage=${perPage}`,
  );
}

export function fetchDeployment(projectId: string, deployId: string) {
  return api.get<Deployment>(`/api/projects/${projectId}/deployments/${deployId}`);
}

export interface CancelDeployResult {
  /** 200 — the deploy was queued and got flipped straight to cancelled. */
  cancelled?: boolean;
  /** 202 — the deploy was running; abort was dispatched, cancellation is async. */
  cancelling?: boolean;
}

/**
 * POST .../cancel. Routed through `api.post` (not the raw-fetch pattern
 * above) because this endpoint always answers with the normal JSON envelope,
 * on 200 AND 202 alike — `api.post` returns `data` for either and throws for
 * 404/409 with `.code` set from `error.code` (TOO_LATE, NOT_RUNNING,
 * NOT_FOUND) and `.message` set to the server's user-facing text, which is
 * exactly what the caller needs to branch on.
 */
export function cancelDeployment(projectId: string, deployId: string): Promise<CancelDeployResult> {
  return api.post<CancelDeployResult>(`/api/projects/${projectId}/deployments/${deployId}/cancel`);
}

/** Возвращает id запущенного деплоя — откат это тоже деплой (QA F-41). */
export async function rollback(projectId: string, sha: string): Promise<string | null> {
  const res = await fetch(`/api/projects/${projectId}/rollback/${sha}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
  });

  const json = (await res.json().catch(() => null)) as {
    error?: { message?: string };
    data?: { deploymentId?: string };
  } | null;

  if (!res.ok) {
    throw new Error(json?.error?.message ?? `Rollback failed (${res.status})`);
  }
  return json?.data?.deploymentId ?? null;
}
