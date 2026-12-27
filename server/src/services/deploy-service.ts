import { eq, sql, and, count } from 'drizzle-orm';
import { deployments } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Deployment } from '@fd/shared';
import { readDeployLog } from '../pipeline/deploy-logs.js';
import { getCommits } from './git-service.js';
import { resolveGithubToken } from './repo-credentials.js';

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  perPage: number;
  totalPages: number;
}

export function getDeploymentsByProject(
  db: DbClient,
  projectId: string,
  page: number = 1,
  perPage: number = 20,
): PaginatedResult<Deployment> {
  const offset = (page - 1) * perPage;

  const totalRow = db
    .select({ total: count() })
    .from(deployments)
    .where(eq(deployments.projectId, projectId))
    .get();

  const rows = db
    .select()
    .from(deployments)
    .where(eq(deployments.projectId, projectId))
    .orderBy(sql`${deployments.createdAt} DESC`)
    .limit(perPage)
    .offset(offset)
    .all();

  const total = totalRow!.total;

  return {
    items: rows as Deployment[],
    total,
    page,
    perPage,
    totalPages: Math.ceil(total / perPage),
  };
}

export function getDeploymentById(
  db: DbClient,
  projectId: string,
  deploymentId: string,
): (Deployment & { logs: string }) | null {
  const row = db
    .select()
    .from(deployments)
    .where(and(eq(deployments.id, deploymentId), eq(deployments.projectId, projectId)))
    .get();

  if (!row) return null;
  return { ...(row as Deployment), logs: readDeployLog(db, deploymentId).join('\n') };
}

export async function resolveLatestCommit(
  db: DbClient,
  project: { repoUrl: string; branch: string },
): Promise<{ sha: string; message: string }> {
  // QA F-7: every GitHub call goes through the one credential entry point —
  // this one powers both «Задеплоить последний» (routes/deploys.ts) and the
  // CMS-portal redeploy (routes/portal.ts), which read the PAT directly and so
  // stayed broken on an install whose GitHub App covered every repository.
  const token = await resolveGithubToken(db, project.repoUrl);
  // CMS-F31: мимо кэша — ВСЕГДА. Эта функция отвечает на вопрос «какой коммит
  // деплоить», и 60-секундный кэш getCommits здесь означал молчаливую
  // публикацию предыдущего состояния. Разбор — в комментарии к getCommits.
  const commits = await getCommits(project.repoUrl, project.branch, token, { skipCache: true });
  if (commits.length === 0) {
    throw new Error('No commits found in repository');
  }
  return { sha: commits[0]!.sha, message: commits[0]!.message };
}
